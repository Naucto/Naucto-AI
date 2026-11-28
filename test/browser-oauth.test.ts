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

test('browser approval issues one code for the registered PKCE client', async t => {
  const backend = express();
  backend.use(express.json());
  backend.post('/ai/oauth/device', (_req, res) => res.json({
    device_code: 'fake-device',
    verification_uri_complete: 'https://frontend.test/assistant/connect?code=TEST-CODE',
  }));
  let approved = false;
  backend.post('/ai/oauth/token', (_req, res) => approved
    ? res.json({ access_token: 'fake-access', refresh_token: 'fake-refresh', token_type: 'Bearer', expires_in: 3600 })
    : res.status(400).json({ error: 'authorization_pending' }));
  const resource = new URL('https://mcp.test/mcp');
  const app = express();
  const oauth = browserOAuth(resource, await serve(backend, t));
  app.use(oauth.router);
  const root = await serve(app, t);
  assert.match(oauth.challenge, /oauth-protected-resource\/mcp/);
  const metadata = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', root));
  assert.equal((await metadata.json()).resource, resource.href);

  const redirect = 'http://127.0.0.1:12345/callback';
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
  const browser = await fetch(authorize);
  // A form-action would also block the redirect to the loopback callback after « Continue ».
  assert.doesNotMatch(browser.headers.get('content-security-policy') ?? '', /form-action/);
  const consent = await browser.text();
  const nonce = consent.match(/<style nonce="([^"]+)">/)?.[1];
  assert(nonce);
  assert(browser.headers.get("content-security-policy")?.includes('nonce-' + nonce));
  assert.match(consent, /Continue to your assistant/);
  assert.match(consent, /https:\/\/frontend.test\/assistant\/connect\?code=TEST-CODE/);
  const attempt = consent.match(/name="attempt" value="([^"]+)"/)?.[1];
  assert(attempt);
  const proceed = () => fetch(new URL('/oauth/continue', root), {
    method: 'POST', body: new URLSearchParams({ attempt }), redirect: 'manual',
  });
  assert.equal((await proceed()).status, 200);
  approved = true;
  const callback = await proceed();
  assert.equal(callback.status, 303);
  const location = new URL(callback.headers.get('location')!);
  assert.equal(location.searchParams.get('state'), 'test-state');
  const code = location.searchParams.get('code');
  assert(code);
  assert.equal((await proceed()).status, 400);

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
