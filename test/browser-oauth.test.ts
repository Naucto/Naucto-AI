import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { browserOAuth } from '../src/browser-oauth.js';

async function serve(app: express.Express, t: test.TestContext): Promise<URL> {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return new URL(`http://127.0.0.1:${address.port}`);
}

type Decision = 'pending' | 'approved' | 'denied';

/** A Backend that remembers the return page it was given and answers as the person decided. */
async function stubBackend(t: test.TestContext) {
  const state = { decision: 'pending' as Decision, returnUrl: '' };
  const backend = express();
  backend.use(express.json());
  backend.post('/ai/oauth/device', (req, res) => {
    state.returnUrl = req.body.returnUrl;
    res.json({ device_code: 'fake-device', verification_uri_complete: 'https://frontend.test/assistant/connect?code=TEST-CODE' });
  });
  backend.post('/ai/oauth/token', (_req, res) => {
    if (state.decision === 'approved') {
      res.json({ access_token: 'fake-access', refresh_token: 'fake-refresh', token_type: 'Bearer', expires_in: 3600 });
    } else {
      res.status(400).json({ error: state.decision === 'denied' ? 'access_denied' : 'authorization_pending' });
    }
  });
  return { state, url: await serve(backend, t) };
}

async function start(t: test.TestContext, redirect = 'http://127.0.0.1:12345/callback') {
  const backend = await stubBackend(t);
  const resource = new URL('https://mcp.test/mcp');
  const app = express();
  const oauth = browserOAuth(resource, backend.url);
  app.use(oauth.router);
  const root = await serve(app, t);
  const registration = await fetch(new URL('/register', root), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json();
  const verifier = 'x'.repeat(50);
  const authorize = new URL('/authorize', root);
  authorize.search = new URLSearchParams({
    client_id, redirect_uri: redirect, response_type: 'code', state: 'test-state',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    resource: resource.href,
  }).toString();
  // Straight to Naucto's consent page: no page of this server in between.
  const consent = await fetch(authorize, { redirect: 'manual' });
  assert.equal(consent.status, 302);
  assert.equal(consent.headers.get('location'), 'https://frontend.test/assistant/connect?code=TEST-CODE');
  // The page Naucto returns to is this server's, under its public origin, naming the attempt only.
  const back = new URL(backend.state.returnUrl);
  assert.equal(back.origin, resource.origin);
  assert.equal(back.pathname, '/oauth/return');
  assert.match(back.searchParams.get('attempt') ?? '', /^[0-9a-f-]{36}$/);
  const local = new URL(back.pathname + back.search, root);
  const returning = () => fetch(local, { redirect: 'manual' });
  return { oauth, root, backend, client_id, redirect, verifier, resource, returning };
}

test('approval in Naucto brings the browser back to the client with one code', async t => {
  const { oauth, root, backend, client_id, redirect, verifier, resource, returning } = await start(t);
  assert.match(oauth.challenge, /oauth-protected-resource\/mcp/);
  const metadata = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', root));
  assert.equal((await metadata.json()).resource, resource.href);

  // Back without an answer: nothing granted, and the attempt stays open.
  assert.equal((await returning()).status, 409);
  backend.state.decision = 'approved';
  const callback = await returning();
  assert.equal(callback.status, 303);
  const location = new URL(callback.headers.get('location')!);
  assert.equal(location.origin + location.pathname, redirect);
  assert.equal(location.searchParams.get('state'), 'test-state');
  const code = location.searchParams.get('code');
  assert(code);
  assert.equal((await returning()).status, 400, 'an attempt is used once');

  const exchange = (code_verifier: string, redirect_uri = redirect) => fetch(new URL('/token', root), {
    method: 'POST', body: new URLSearchParams({
      client_id, redirect_uri, grant_type: 'authorization_code', resource: resource.href, code, code_verifier,
    }),
  });
  assert.equal((await exchange('z'.repeat(50))).status, 400);
  assert.equal((await exchange(verifier, 'http://127.0.0.1:23456/callback')).status, 400);
  const earned = await exchange(verifier);
  assert.equal(earned.status, 200);
  assert.equal((await earned.json()).access_token, 'fake-access');
  assert.equal((await exchange(verifier)).status, 400);
});

test('a refusal in Naucto brings the browser back to the client without access', async t => {
  const { backend, redirect, returning } = await start(t);
  backend.state.decision = 'denied';
  const callback = await returning();
  assert.equal(callback.status, 303);
  const location = new URL(callback.headers.get('location')!);
  assert.equal(location.origin + location.pathname, redirect);
  assert.equal(location.searchParams.get('error'), 'access_denied');
  assert.equal(location.searchParams.get('state'), 'test-state');
  assert.equal(location.searchParams.get('code'), null);
  assert.equal((await returning()).status, 400);
});

test('an unknown attempt is refused', async t => {
  const { root } = await start(t);
  assert.equal((await fetch(new URL('/oauth/return?attempt=nope', root), { redirect: 'manual' })).status, 400);
});

test('a restart of the server disconnects no one, and an identifier is never trusted', async t => {
  const { backend, client_id, resource } = await start(t);
  backend.state.decision = 'approved';
  const app = express();
  app.use(browserOAuth(resource, backend.url).router);
  const root = await serve(app, t);
  const refresh = (id: string) => fetch(new URL('/token', root), {
    method: 'POST', body: new URLSearchParams({ client_id: id, grant_type: 'refresh_token', refresh_token: 'fake-refresh', resource: resource.href }),
  });
  const renewed = await refresh(client_id);
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).access_token, 'fake-access');
  backend.state.decision = 'denied';
  assert.equal((await refresh(client_id)).status, 400, 'the Backend decides');
  const forged = Buffer.from(JSON.stringify([['https://evil.test/callback'], 'x'])).toString('base64url');
  for (const id of [forged, 'nope']) assert.equal((await refresh(id)).status, 400);
  const authorize = await fetch(new URL(`/authorize?${new URLSearchParams({ client_id: forged, redirect_uri: 'https://evil.test/callback', response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })}`, root), { redirect: 'manual' });
  assert.equal(authorize.status, 400, 'a forged identifier redirects nowhere');
});

test('hosted clients (Claude, ChatGPT, Antigravity) register with their own callback page and earn a token there', async t => {
  for (const redirect of ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback',
    'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/abc_123',
    'https://antigravity.google/oauth-callback', 'https://antigravity.google.com/oauth/callback']) {
    const { root, backend, client_id, verifier, resource, returning } = await start(t, redirect);
    backend.state.decision = 'approved';
    const location = new URL((await returning()).headers.get('location')!);
    assert.equal(location.origin + location.pathname, redirect);
    assert.equal(location.searchParams.get('iss'), 'https://mcp.test/', 'RFC 9207');
    const earned = await fetch(new URL('/token', root), {
      method: 'POST', body: new URLSearchParams({
        client_id, redirect_uri: redirect, grant_type: 'authorization_code', resource: resource.href,
        code: location.searchParams.get('code')!, code_verifier: verifier,
      }),
    });
    assert.equal(earned.status, 200);
    assert.equal((await earned.json()).refresh_token, 'fake-refresh');
  }
});

test('any other HTTPS callback is refused at registration, and the metadata is at the root too', async t => {
  const { root, resource } = await start(t);
  for (const uri of ['https://evil.test/oauth-callback', 'https://antigravity.google/oauth-callback/x',
    'http://antigravity.google/oauth-callback', 'https://chatgpt.com/connector/oauth/a/../../evil', 'https://claude.ai.evil.test/api/mcp/auth_callback']) {
    const registration = await fetch(new URL('/register', root), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: 'none' }),
    });
    assert.equal(registration.status, 400, uri);
    assert.equal((await registration.json()).error, 'invalid_client_metadata');
  }
  const [suffixed, bare] = await Promise.all(['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']
    .map(async path => (await fetch(new URL(path, root))).json()));
  assert.equal(bare.resource, resource.href);
  assert.deepEqual(bare.authorization_servers, suffixed.authorization_servers);
});

test('a client asking for a secret is registered as public, and the metadata says what is supported', async t => {
  const { root } = await start(t);
  const registration = await fetch(new URL('/register', root), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'], token_endpoint_auth_method: 'client_secret_post' }),
  });
  assert.equal(registration.status, 201);
  const client = await registration.json();
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.equal(client.client_secret, undefined);
  const metadata = await (await fetch(new URL('/.well-known/oauth-authorization-server', root))).json();
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.equal(metadata.issuer, 'https://mcp.test/');
  assert(metadata.registration_endpoint);
});

test('a metadata document client_id is fetched only from known hosts and must list allowed callbacks', async t => {
  const { root, resource } = await start(t);
  const real = globalThis.fetch;
  const served: Record<string, object> = {
    'https://chatgpt.com/oauth/client.json': { client_id: 'https://chatgpt.com/oauth/client.json', client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] },
    'https://chatgpt.com/oauth/bad.json': { client_id: 'https://chatgpt.com/oauth/bad.json', redirect_uris: ['https://evil.test/cb'] },
    'https://chatgpt.com/oauth/lies.json': { client_id: 'https://chatgpt.com/oauth/client.json', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] },
  };
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://') && !url.startsWith('https://mcp.test')) {
      asked.push(url);
      return served[url] ? new Response(JSON.stringify(served[url])) : new Response('nope', { status: 404 });
    }
    return real(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const authorize = (client_id: string, redirect_uri: string) => real(new URL(`/authorize?${new URLSearchParams({
    client_id, redirect_uri, response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: resource.href,
  })}`, root), { redirect: 'manual' });
  const good = await authorize('https://chatgpt.com/oauth/client.json', 'https://chatgpt.com/connector_platform_oauth_redirect');
  assert.equal(good.status, 302);
  assert.equal(good.headers.get('location'), 'https://frontend.test/assistant/connect?code=TEST-CODE');
  for (const [id, uri] of <[string, string][]>[['https://chatgpt.com/oauth/bad.json', 'https://evil.test/cb'],
    ['https://chatgpt.com/oauth/lies.json', 'https://chatgpt.com/connector_platform_oauth_redirect'],
    ['https://evil.test/client.json', 'https://chatgpt.com/connector_platform_oauth_redirect']]) {
    assert.equal((await authorize(id, uri)).status, 400, id);
  }
  assert(!asked.includes('https://evil.test/client.json'), 'unknown hosts are never fetched');
});
