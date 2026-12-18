import { randomUUID } from 'node:crypto';
import express from 'express';
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { OAuthTokensSchema, type OAuthClientInformationFull, type OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const LOGIN_WINDOW = 10 * 60_000;
const ATTEMPT_LIMIT = 100;
const CLIENT_ID_MAX = 4096;
const METADATA_MAX = 16 * 1024;
const METADATA_TTL = 10 * 60_000;

type Pending = {
  clientId: string;
  params: AuthorizationParams;
  deviceCode: string;
  deadline: number;
  busy: boolean;
};
type Code = { clientId: string; params: AuthorizationParams; tokens: OAuthTokens; deadline: number };

/** Back to the client, saying which server answered (RFC 9207) so it can tell two servers apart. */
function callback(params: AuthorizationParams, issuer: string, key: 'code' | 'error', value: string): string {
  const uri = new URL(params.redirectUri);
  uri.searchParams.set(key, value);
  if (params.state !== undefined) uri.searchParams.set('state', params.state);
  uri.searchParams.set('iss', issuer);
  return uri.href;
}

/**
 * Clients that take the code back on a page of their own instead of a callback on this machine.
 * Exact addresses only: any HTTPS page would let a registration send a person's code anywhere.
 */
const HOSTED_REDIRECTS = new Set([
  'https://claude.ai/api/mcp/auth_callback', // Claude on the web, desktop and Cowork
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect', // ChatGPT apps and connectors
  'https://platform.openai.com/apps-manage/oauth', // OpenAI's app review
  'https://antigravity.google/oauth-callback', // Antigravity app, CLI and IDE
  'https://antigravity.google.com/oauth/callback', // Antigravity remote agents
]);
/** ChatGPT's per-connection callback, for servers it registered before the stable one. */
const CHATGPT_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;

/**
 * Client ID Metadata Documents: the client_id is the address of a JSON document describing the
 * client. Only these hosts are fetched, so a client_id can't point this server anywhere else, and
 * the redirect URIs the document lists still have to be ones allowed above.
 */
const METADATA_HOSTS = new Set(['claude.ai', 'claude.com', 'chatgpt.com', 'antigravity.google']);

function allowedRedirect(value: string): boolean {
  if (HOSTED_REDIRECTS.has(value) || CHATGPT_CALLBACK.test(value)) return true;
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    || url.hostname === 'localhost') && !url.username && !url.password && !url.hash;
}

/**
 * A registration is its own identifier, so a restart forgets none of them. Nothing is trusted for
 * being in it: registering is open to anyone, and what it says is checked again when it is read.
 */
function clientId(redirectUris: string[], name?: string): string {
  return Buffer.from(JSON.stringify([redirectUris, name?.slice(0, 70) ?? null])).toString('base64url');
}
function readClient(id: string): OAuthClientInformationFull | undefined {
  if (id.length > CLIENT_ID_MAX) return undefined;
  try {
    const [uris, name] = JSON.parse(Buffer.from(id, 'base64url').toString()) as [unknown, unknown];
    if (!Array.isArray(uris) || !uris.length || uris.length > 4
      || !uris.every(uri => typeof uri === 'string' && allowedRedirect(uri))) return undefined;
    return { client_id: id, redirect_uris: uris as string[], token_endpoint_auth_method: 'none',
      ...(typeof name === 'string' ? { client_name: name.slice(0, 70) } : {}) };
  } catch { return undefined; }
}

function metadataDocumentUrl(id: string): URL | undefined {
  if (!id.startsWith('https://') || id.length > 512) return undefined;
  try {
    const url = new URL(id);
    return url.href === id && METADATA_HOSTS.has(url.hostname) && !url.port && !url.username
      && !url.password && !url.search && !url.hash && url.pathname !== '/' ? url : undefined;
  } catch { return undefined; }
}

const documents = new Map<string, { client?: OAuthClientInformationFull; deadline: number }>();

async function fetchMetadataDocument(url: URL): Promise<OAuthClientInformationFull | undefined> {
  const cached = documents.get(url.href);
  if (cached && cached.deadline > Date.now()) return cached.client;
  let client: OAuthClientInformationFull | undefined;
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5_000), headers: { Accept: 'application/json' } });
    const raw = response.ok ? await response.text() : '';
    if (raw && raw.length <= METADATA_MAX) {
      const doc = JSON.parse(raw) as { client_id?: unknown; client_name?: unknown; redirect_uris?: unknown };
      const uris = doc.redirect_uris;
      if (doc.client_id === url.href && Array.isArray(uris) && uris.length && uris.length <= 8
        && uris.every(uri => typeof uri === 'string' && allowedRedirect(uri))) {
        client = { client_id: url.href, redirect_uris: uris as string[], token_endpoint_auth_method: 'none',
          ...(typeof doc.client_name === 'string' ? { client_name: doc.client_name.slice(0, 70) } : {}) };
      }
    }
  } catch { /* unreadable: no client */ }
  for (const [key, item] of documents) if (item.deadline <= Date.now()) documents.delete(key);
  if (documents.size < 64) documents.set(url.href, { client, deadline: Date.now() + METADATA_TTL });
  return client;
}

/** Naucto's consent page: HTTPS, or HTTP on this machine for a local Frontend. */
function safeConsent(url: URL): boolean {
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost';
  return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) && !url.username && !url.password;
}

/** Preview authorization adapter. The Backend remains the issuer of Naucto account grants. */
export function browserOAuth(resource: URL, backend: URL) {
  if (resource.protocol !== 'https:' || resource.pathname !== '/mcp' || resource.username
    || resource.password || resource.search || resource.hash) {
    throw new Error('NAUCTO_MCP_PUBLIC_URL must be the HTTPS URL of /mcp');
  }
  const issuer = new URL(resource.origin);
  const pending = new Map<string, Pending>();
  const codes = new Map<string, Code>();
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

  const provider: OAuthServerProvider = {
    clientsStore: {
      async getClient(id) {
        const document = metadataDocumentUrl(id);
        return document ? fetchMetadataDocument(document) : readClient(id);
      },
      registerClient(input) {
        // Every client is public and proves itself with PKCE. One asking for a secret is registered
        // as public anyway (RFC 7591 lets the server change what was asked), and gets none.
        if (!input.redirect_uris.length
          || input.redirect_uris.length > 4 || input.redirect_uris.some(uri => !allowedRedirect(uri))) {
          throw new InvalidClientMetadataError('Use a public client with HTTP loopback redirect URIs, or a known hosted one');
        }
        const { client_secret: _secret, client_secret_expires_at: _expiry, ...rest } = input;
        const client = { ...rest, token_endpoint_auth_method: 'none', client_id: clientId(input.redirect_uris, input.client_name), client_id_issued_at: Math.floor(Date.now() / 1000) };
        if (client.client_id.length > CLIENT_ID_MAX) throw new InvalidClientMetadataError('Redirect URIs are too long');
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
      pending.set(id, { clientId: client.client_id, params, deviceCode: '', deadline: at + LOGIN_WINDOW, busy: true });
      try {
        // Naucto sends the browser back here once the person answered, with this attempt only:
        // the decision itself is read from the Backend, never from the address.
        const back = new URL('/oauth/return', resource.origin);
        back.searchParams.set('attempt', id);
        const started = await backendPost('/ai/oauth/device', {
          clientName: client.client_name?.slice(0, 70) || 'MCP client',
          returnUrl: back.href,
        });
        if (!started.ok || typeof started.body.device_code !== 'string') throw new ServerError('Naucto authorization unavailable');
        const url = new URL(started.body.verification_uri_complete);
        if (!safeConsent(url)) throw new ServerError('Naucto approval URL is invalid');
        pending.set(id, { clientId: client.client_id, params, deviceCode: started.body.device_code,
          deadline: at + LOGIN_WINDOW, busy: false });
        // Straight to Naucto's own consent page, in the same tab.
        res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        res.redirect(302, url.href);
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
      return record.tokens;
    },
    // The Backend issued the token and replaces it at each use: it alone says whether it is good.
    async exchangeRefreshToken(_client, refreshToken, scopes, requestedResource) {
      validateResource(requestedResource);
      if (scopes?.length) throw new InvalidRequestError('Custom scopes are not supported');
      let result;
      try {
        result = await backendPost('/ai/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshToken });
      } catch {
        throw new ServerError('Naucto token endpoint unavailable');
      }
      if (!result.ok) throw new InvalidGrantError('Naucto refused the refresh token');
      return OAuthTokensSchema.parse(result.body);
    },
    async verifyAccessToken() {
      // The existing MCP handler verifies every bearer token with the Naucto Backend.
      throw new Error('Use the Naucto resource handler to verify access tokens');
    },
  };

  /**
   * Where Naucto's consent page sends the browser after the answer. The attempt only says which
   * authorization this is; whether it was approved is asked to the Backend with the device code,
   * which never left this server. Then back to the client's registered redirect, with its state.
   */
  router.get('/oauth/return', async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    const id = typeof req.query.attempt === 'string' ? req.query.attempt : '';
    const item = pending.get(id);
    if (!item || item.deadline <= Date.now()) {
      res.status(400).type('text').send('This Naucto connection has expired. Start again from your MCP client.');
      return;
    }
    if (item.busy) {
      res.status(409).type('text').send('This Naucto connection is already being completed.');
      return;
    }
    item.busy = true;
    try {
      const result = await backendPost('/ai/oauth/token', { grant_type: DEVICE_GRANT, device_code: item.deviceCode });
      if (!result.ok && ['authorization_pending', 'slow_down'].includes(result.body.error)) {
        // Back here without an answer (the address typed by hand): nothing is granted, and the
        // attempt stays open for the consent page to send the browser back again.
        res.status(409).type('text').send('Answer in Naucto first; the page brings you back here.');
        return;
      }
      pending.delete(id);
      if (!result.ok) {
        res.redirect(303, callback(item.params, issuer.href, 'error', 'access_denied'));
        return;
      }
      const code = randomUUID();
      codes.set(code, { clientId: item.clientId, params: item.params, tokens: OAuthTokensSchema.parse(result.body),
        deadline: Date.now() + 60_000 });
      res.redirect(303, callback(item.params, issuer.href, 'code', code));
    } catch {
      res.status(502).type('text').send('Naucto could not confirm the answer. Start again from your MCP client.');
    } finally {
      item.busy = false;
    }
  });
  // Some clients look for the metadata at the root before the address the challenge names.
  const rootResourceMetadata = metadataHandler({ resource: resource.href, authorization_servers: [issuer.href] });
  router.use('/.well-known/oauth-protected-resource', (req, res, next) => {
    if (req.path === '/') rootResourceMetadata(req, res, next); else next();
  });
  // The SDK's metadata, plus what this server does beyond it: CIMD, the iss it returns, and the
  // one way clients authenticate (public, with PKCE).
  router.use('/.well-known/oauth-authorization-server', metadataHandler({
    ...createOAuthMetadata({ provider, issuerUrl: issuer }),
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  }));
  router.use(mcpAuthRouter({ provider, issuerUrl: issuer, resourceServerUrl: resource }));
  return { router, challenge: `Bearer resource_metadata="${getOAuthProtectedResourceMetadataUrl(resource)}"` };
}
