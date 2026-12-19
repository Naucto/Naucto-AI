import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { trustedProxyHops } from '../src/http.js';

const server = createServer();
let base: string;
test.before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
  process.env.NAUCTO_MCP_HOSTS = new URL(base).host;
  process.env.NAUCTO_MCP_PUBLIC_URL = 'https://mcp.test/mcp';
  process.env.NAUCTO_TRUST_PROXY = '';
  process.env.NAUCTO_CREDENTIALS = '/dev/null';
  const { app } = await import('../src/server.js');
  server.on('request', app);
});
test.after(() => server.close());

const post = (path: string, body: string, extra: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body });

test('proxy hop defaults and overrides are bounded to nonnegative integers', () => {
  assert.equal(trustedProxyHops(undefined, false), 0);
  assert.equal(trustedProxyHops('', true), 1);
  assert.equal(trustedProxyHops('0', true), 0);
  assert.equal(trustedProxyHops('2', true), 2);
  for (const raw of ['true', ' ', '1.2', '-1', 'Infinity', '1e3', '9007199254740992']) {
    assert.throws(() => trustedProxyHops(raw, true), /NAUCTO_TRUST_PROXY/);
  }
});

test('hosted OAuth meters each client behind the ingress and ignores more distant addresses', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  const remaining = async (chain: string) => {
    const response = await post('/register', '{}', { 'x-forwarded-for': chain });
    assert.equal(response.status, 400); // No client metadata. Registration still counts toward the limit.
    return response.headers.get('ratelimit-remaining');
  };
  assert.equal(await remaining('192.0.2.1'), '19');
  assert.equal(await remaining('192.0.2.2'), '19');
  assert.equal(await remaining('192.0.2.3, 192.0.2.1'), '18');
  assert.equal(logged.mock.callCount(), 0);
});

test('malformed MCP input returns a JSON-RPC error with only safe diagnostics', async t => {
  const logs: string[] = [];
  t.mock.method(console, 'warn', (line: string) => logs.push(line));
  for (const body of ['[\n' + '  0,'.repeat(10000), '[1,2,"secret-body"', '["é",']) {
    const response = await post('/mcp?key=secret-query', body, { authorization: 'Bearer secret-token' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
    const requestId = response.headers.get('x-request-id');
    assert.ok(requestId);
    assert.deepEqual(JSON.parse(logs.at(-1)!), {
      event: 'request_body_rejected', requestId, endpoint: '/mcp', method: 'POST',
      status: 400, reason: 'entity.parse.failed', contentLength: Buffer.byteLength(body), receivedBytes: Buffer.byteLength(body),
    });
  }
  assert.equal((await post('/mcp', '[', { origin: 'https://example.test' })).status, 403);
  assert.equal((await post('/mcp', '{}')).status, 401);
  assert.equal((await fetch(base + '/healthz')).status, 200);
  assert.equal(logs.length, 3);
  assert.doesNotMatch(logs.join(''), /secret|SyntaxError|body-parser/);
});

test('OAuth keeps its own body limit and returns OAuth JSON for parser failures', async t => {
  t.mock.method(console, 'warn', () => {});
  for (const [body, status] of [['[', 400], [JSON.stringify({ data: 'x'.repeat(110000) }), 413]] as const) {
    const response = await post('/register', body);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, 'invalid_request');
  }
  const unsupported = await post('/mcp', '{}', { 'content-type': 'application/json; charset=bogus' });
  assert.equal(unsupported.status, 415);
  assert.equal((await unsupported.json()).error.code, -32600);
});
