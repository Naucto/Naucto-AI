import { createHash, randomBytes, randomUUID } from 'node:crypto';
import express from 'express';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { OAuthTokensSchema, type OAuthClientInformationFull, type OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const LOGIN_WINDOW = 10 * 60_000;
const CLIENT_LIMIT = 500;
const ATTEMPT_LIMIT = 100;
const REFRESH_LIMIT = 2000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

type Pending = {
  clientId: string;
  params: AuthorizationParams;
  deviceCode: string;
  verificationUrl: string;
  deadline: number;
  busy: boolean;
};
type Code = { clientId: string; params: AuthorizationParams; tokens: OAuthTokens; deadline: number };

function html(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function page(res: express.Response, id: string, url: string, message = ''): void {
  const nonce = randomBytes(18).toString('base64');
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    // Browsers may apply form-action to the redirect back to the client's loopback callback.
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
  });
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect your assistant · Naucto</title>
  <style nonce="${nonce}">
    :root { color-scheme: dark; font: 100%/1.5 system-ui, sans-serif; background: #11131b; color: #f2f4ff; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: clamp(1rem, 5vw, 3rem); min-height: 100vh; display: grid; place-items: center; }
    main { width: min(100%, 32rem); padding: clamp(1.25rem, 5vw, 2.5rem); background: #1a1d29;
      border: 1px solid #373c50; border-radius: 1.25rem; }
    .brand { margin: 0 0 .75rem; font-weight: 750; color: #b9afff; }
    h1 { font-size: clamp(1.7rem, 6vw, 2.25rem); line-height: 1.15; margin: 0; letter-spacing: -.025em; }
    h2 { font-size: 1rem; margin: 0; }
    ol { padding-inline-start: 1.5rem; margin: 1.75rem 0 0; }
    li { padding-inline-start: .35rem; }
    li + li { border-top: 1px solid #373c50; margin-top: 1.25rem; padding-top: 1.25rem; }
    li::marker { color: #b9afff; font-weight: 750; }
    p { color: #c2c6d9; margin: .35rem 0 .85rem; }
    .status { padding: .75rem 1rem; border: 1px solid #9d87e7; border-radius: .65rem; margin-top: 1.25rem; }
    a, button { display: inline-flex; align-items: center; justify-content: center; max-width: 100%;
      min-height: 2.75rem; padding: .55rem .95rem; border: 1px solid transparent; border-radius: .65rem;
      font: inherit; font-weight: 700; text-decoration: none; text-align: center; }
    a { background: #b9afff; color: #17112e; }
    button { background: transparent; color: #efeaff; border-color: #8780a7; cursor: pointer; }
    a:hover { background: #d0c7ff; }
    button:hover { background: #2c2840; }
    :is(a, button):focus-visible { outline: 3px solid #d0c7ff; outline-offset: 4px; }
    @media (max-width: 30rem) { a, button { width: 100%; } }
  </style>
</head>
<body>
  <main aria-labelledby="title">
    <p class="brand">Naucto</p>
    <h1 id="title">Connect your assistant</h1>
    ${message ? `<p class="status" role="status">${html(message)}</p>` : ''}
    <ol>
      <li>
        <h2>Approve in Naucto</h2>
        <p>Sign in and approve this connection in the new tab. Keep this tab open.</p>
        <a href="${html(url)}" target="_blank" rel="noopener noreferrer">Open Naucto in a new tab</a>
      </li>
      <li>
        <h2>Return to your assistant</h2>
        <p>After approving, come back to this tab and continue. Keep your assistant’s sign-in running.</p>
        <form method="post" action="/oauth/continue">
          <input type="hidden" name="attempt" value="${html(id)}">
          <button type="submit">Continue to your assistant</button>
        </form>
      </li>
    </ol>
  </main>
</body>
</html>`);
}

function callback(params: AuthorizationParams, key: 'code' | 'error', value: string): string {
  const uri = new URL(params.redirectUri);
  uri.searchParams.set(key, value);
  if (params.state !== undefined) uri.searchParams.set('state', params.state);
  return uri.href;
}

function publicLoopbackRedirect(value: string): boolean {
  const url = new URL(value);
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    || url.hostname === 'localhost') && !url.username && !url.password && !url.hash;
}

/** Preview authorization adapter. The Backend remains the issuer of Naucto account grants. */
export function browserOAuth(resource: URL, backend: URL) {
  if (resource.protocol !== 'https:' || resource.pathname !== '/mcp' || resource.username
    || resource.password || resource.search || resource.hash) {
    throw new Error('NAUCTO_MCP_PUBLIC_URL must be the HTTPS URL of /mcp');
  }
  const clients = new Map<string, OAuthClientInformationFull>();
  const pending = new Map<string, Pending>();
  const codes = new Map<string, Code>();
  const refreshOwners = new Map<string, string>();
  const router = express.Router();

  async function backendPost(path: string, body: object) {
    const response = await fetch(new URL(path, backend), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    return { ok: response.ok, body: await response.json() };
  }

  function validateResource(requested?: URL): void {
    if (requested && requested.href !== resource.href) {
      throw new InvalidRequestError('resource does not identify this MCP server');
    }
  }

  function getCode(client: OAuthClientInformationFull, value: string): Code {
    const record = codes.get(value);
    if (!record || record.deadline <= Date.now() || record.clientId !== client.client_id) {
      throw new InvalidGrantError('Unknown or expired authorization code');
    }
    return record;
  }

  function registerRefresh(client: OAuthClientInformationFull, tokens: OAuthTokens): void {
    if (tokens.refresh_token) {
      if (refreshOwners.size >= REFRESH_LIMIT) {
        const oldest = refreshOwners.keys().next().value;
        if (oldest) refreshOwners.delete(oldest);
      }
      refreshOwners.set(digest(tokens.refresh_token), client.client_id);
    }
  }

  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient: id => clients.get(id),
      registerClient(input) {
        if (input.token_endpoint_auth_method !== 'none' || !input.redirect_uris.length
          || input.redirect_uris.length > 4 || input.redirect_uris.some(uri => !publicLoopbackRedirect(uri))) {
          throw new InvalidClientMetadataError('Use a public client with HTTP loopback redirect URIs');
        }
        if (clients.size >= CLIENT_LIMIT) {
          throw new ServerError('Preview client registration limit reached');
        }
        const client = { ...input, client_id: randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) };
        clients.set(client.client_id, client);
        return client;
      },
    },
    async authorize(client, params, res) {
      validateResource(params.resource);
      if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) || params.scopes?.length) {
        throw new InvalidRequestError('Use S256 PKCE without custom scopes');
      }
      const at = Date.now();
      for (const [id, item] of pending) if (item.deadline <= at) pending.delete(id);
      for (const [id, item] of codes) if (item.deadline <= at) codes.delete(id);
      if (pending.size + codes.size >= ATTEMPT_LIMIT) {
        throw new ServerError('Too many pending Naucto connections');
      }
      const id = randomUUID();
      // Reserve a slot before making a network request.
      pending.set(id, { clientId: client.client_id, params, deviceCode: '', verificationUrl: '',
        deadline: at + LOGIN_WINDOW, busy: true });
      try {
        const started = await backendPost('/ai/oauth/device', { clientName: client.client_name?.slice(0, 70) || 'MCP client' });
        if (!started.ok || typeof started.body.device_code !== 'string') throw new ServerError('Naucto authorization unavailable');
        const url = new URL(started.body.verification_uri_complete);
        if (url.protocol !== 'https:' || url.username || url.password) throw new ServerError('Naucto approval URL is invalid');
        pending.set(id, { clientId: client.client_id, params, deviceCode: started.body.device_code,
          verificationUrl: url.href, deadline: at + LOGIN_WINDOW, busy: false });
        page(res, id, url.href);
      } catch {
        pending.delete(id);
        throw new ServerError('Naucto authorization unavailable');
      }
    },
    async challengeForAuthorizationCode(client, code) {
      return getCode(client, code).params.codeChallenge;
    },
    async exchangeAuthorizationCode(client, value, _verifier, redirectUri, requestedResource) {
      validateResource(requestedResource);
      const record = getCode(client, value);
      if (redirectUri !== record.params.redirectUri) throw new InvalidGrantError('Redirect URI differs');
      codes.delete(value);
      registerRefresh(client, record.tokens);
      return record.tokens;
    },
    async exchangeRefreshToken(client, refreshToken, scopes, requestedResource) {
      validateResource(requestedResource);
      if (scopes?.length) throw new InvalidRequestError('Custom scopes are not supported');
      const key = digest(refreshToken);
      if (refreshOwners.get(key) !== client.client_id) throw new InvalidGrantError('Unknown refresh token');
      refreshOwners.delete(key);
      let result;
      try {
        result = await backendPost('/ai/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken });
      } catch {
        refreshOwners.set(key, client.client_id);
        throw new ServerError('Naucto token endpoint unavailable');
      }
      if (!result.ok) throw new InvalidGrantError('Naucto refused the refresh token');
      const tokens = OAuthTokensSchema.parse(result.body);
      registerRefresh(client, tokens);
      return tokens;
    },
    async verifyAccessToken() {
      // The existing MCP handler verifies every bearer token with the Naucto Backend.
      throw new Error('Use the Naucto resource handler to verify access tokens');
    },
  };

  router.post('/oauth/continue', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
    const id = typeof req.body?.attempt === 'string' ? req.body.attempt : '';
    const item = pending.get(id);
    if (!item || item.deadline <= Date.now()) {
      res.status(400).type('text').send('This Naucto connection has expired. Start again from your MCP client.');
      return;
    }
    if (item.busy) {
      res.status(409).type('text').send('A check is already in progress.');
      return;
    }
    item.busy = true;
    try {
      const result = await backendPost('/ai/oauth/token', { grant_type: DEVICE_GRANT, device_code: item.deviceCode });
      if (!result.ok && ['authorization_pending', 'slow_down'].includes(result.body.error)) {
        page(res, id, item.verificationUrl, 'Approve in Naucto, then wait a few seconds and continue.');
        return;
      }
      pending.delete(id);
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      if (!result.ok) {
        res.redirect(303, callback(item.params, 'error', 'access_denied'));
        return;
      }
      const code = randomUUID();
      codes.set(code, { clientId: item.clientId, params: item.params, tokens: OAuthTokensSchema.parse(result.body),
        deadline: Date.now() + 60_000 });
      res.redirect(303, callback(item.params, 'code', code));
    } catch {
      res.status(502);
      page(res, id, item.verificationUrl, 'Naucto could not verify the approval. Try again.');
    } finally {
      item.busy = false;
    }
  });
  router.use(mcpAuthRouter({ provider, issuerUrl: new URL(resource.origin), resourceServerUrl: resource }));
  return { router, challenge: `Bearer resource_metadata="${getOAuthProtectedResourceMetadataUrl(resource)}"` };
}
