import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { TokenSource, login, readTokens } from '../src/credentials.js';

/** A Backend that answers pending twice, then the tokens; refresh hands out a new pair. */
async function stubBackend(): Promise<{ url: string; bodies: Record<string, unknown>[]; close: () => void }> {
  const bodies: Record<string, unknown>[] = [];
  let polls = 0;
  let rotation = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      bodies.push(body);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/ai/oauth/device') {
        res.end(JSON.stringify({ device_code: 'naucto_dc_x', user_code: 'WDJB-MJHT', verification_uri: 'http://front/assistant/connect', verification_uri_complete: 'http://front/assistant/connect?code=WDJB-MJHT', interval: 1, expires_in: 600 }));
        return;
      }
      if (body.grant_type === 'refresh_token') {
        rotation += 1;
        res.end(JSON.stringify({ access_token: `naucto_at_${String(rotation).repeat(64)}`, refresh_token: `naucto_rt_${String(rotation).repeat(64)}`, expires_in: 3600 }));
        return;
      }
      polls += 1;
      if (polls < 3) { res.statusCode = 400; res.end(JSON.stringify({ error: polls === 1 ? 'authorization_pending' : 'slow_down' })); return; }
      res.end(JSON.stringify({ access_token: `naucto_at_${'a'.repeat(64)}`, refresh_token: `naucto_rt_${'a'.repeat(64)}`, expires_in: 3600 }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies, close: () => server.close() };
}

test('login: shows the code, waits for the approval and slows down when asked', async () => {
  const backend = await stubBackend();
  try {
    const shown: string[] = [];
    const waits: number[] = [];
    const tokens = await login(backend.url, 'Test', code => shown.push(code), async ms => { waits.push(ms); });
    assert.deepEqual(shown, ['WDJB-MJHT']);
    assert.deepEqual(waits, [1000, 1000, 6000]);
    assert.equal(tokens.access_token, `naucto_at_${'a'.repeat(64)}`);
    assert.equal(backend.bodies[0]?.clientName, 'Test');
  } finally { backend.close(); }
});

test('login: an expiring token is renewed once, and the file follows', async () => {
  const backend = await stubBackend();
  const path = join(mkdtempSync(join(tmpdir(), 'naucto-login-')), 'credentials.json');
  try {
    const source = new TokenSource({ access_token: 'naucto_at_old', refresh_token: 'naucto_rt_old', expiresAt: Date.now(), backend: backend.url, clientName: 'Test' }, path);
    const [first, second] = await Promise.all([source.access(), source.access()]);
    assert.equal(first, second, 'two racing requests share one renewal');
    assert.equal(backend.bodies.filter(body => body.grant_type === 'refresh_token').length, 1);
    assert.equal((await readTokens(path))?.access_token, first);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(await source.access(), first, 'a fresh token is not renewed again');
    assert.match(readFileSync(path, 'utf8'), /naucto_rt_1/);
  } finally { backend.close(); }
});
