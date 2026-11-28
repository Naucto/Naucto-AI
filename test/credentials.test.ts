import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditableGame, encodeState } from '@naucto/engine/headless';
import * as Y from 'yjs';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/**
 * The endpoint lends the server's own key to a request that carried no credential. That is only
 * defensible on a loopback bind, where the caller is the owner anyway; these pin both halves of
 * that, and that a client's own key is used in preference to the server's.
 */
const KEY = `naucto_at_${'b'.repeat(64)}`;
/** This machine's own connection, as `npm run login` leaves it: a fresh access token. */
const OWN = `naucto_at_${'c'.repeat(64)}`;
const credentials = join(mkdtempSync(join(tmpdir(), 'naucto-ai-')), 'credentials.json');
writeFileSync(credentials, JSON.stringify({ access_token: OWN, refresh_token: `naucto_rt_${'d'.repeat(64)}`, expiresAt: Date.now() + 3_600_000, backend: 'http://127.0.0.1:1', clientName: 'test' }));
/** A real saved game, as the server hands states out. */
const saved = (() => {
  const doc = new Y.Doc();
  new EditableGame(doc).seedDefaults();
  const state = encodeState(doc);
  doc.destroy();
  return state;
})();

test('credentials: a client token is used, a stranger gets nothing, and the own connection is loopback-only', async () => {
  const borrows: string[] = [];
  const backend = createServer((req, res) => {
    borrows.push(String(req.headers.authorization));
    res.setHeader('content-type', 'application/json');
    if (req.url === '/ai/mcp/connection') res.end(JSON.stringify({ projectId: '00000000-0000-4000-8000-000000000007', userId: '00000000-0000-4000-8000-000000000001', name: 'Solo', expiresAt: null }));
    else if (req.url === '/ai/mcp/workspace?source=draft') res.end(JSON.stringify({ source: 'draft', revision: 1, snapshot: saved, updatedAt: null }));
    else { res.statusCode = 404; res.end('{}'); }
  }).listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const backendPort = (backend.address() as { port: number }).port;
  let handler: RequestListener;
  const server = createServer((req, res) => handler(req, res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  process.env.NAUCTO_BACKEND_URL = `http://127.0.0.1:${backendPort}`;
  process.env.NAUCTO_MCP_HOSTS = `127.0.0.1:${port}`;
  process.env.NAUCTO_CREDENTIALS = credentials;
  process.env.NAUCTO_PROJECT = '9';
  process.env.HOST = '127.0.0.1';
  const { app } = await import('../src/server.js');
  handler = app;
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const client = new Client({ name: 'test', version: '1' });
  const post = (headers: Record<string, string>) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
  try {
    // The client's own key reaches the backend as itself, with the project it asked for.
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${KEY}`, 'x-naucto-project': '4' } } }));
    const read = await client.callTool({ name: 'read_project', arguments: {} });
    assert.equal(read.isError, undefined);
    assert.ok(borrows.length > 0, 'the request reached the backend');
    assert.ok(
      borrows.every(value => value === `Bearer ${KEY}`),
      'every call carried the client key, never the server one',
    );
    assert.ok(
      !borrows.some(value => value.includes(String(process.env.NAUCTO_PROJECT))),
      'no project id was smuggled into the credential',
    );

    // A credential we do not recognise is refused, not quietly served as the server's key: that
    // would answer one client's identity with another's.
    const before = borrows.length;
    assert.equal((await post({ authorization: 'Bearer nonsense' })).status, 401);
    assert.equal((await post({ authorization: 'Bearer naucto_at_short' })).status, 401);
    assert.equal(borrows.length, before, 'no unrecognised credential reached the backend');

    // Nothing sent, on loopback: the machine's own connection, as itself.
    const own = new Client({ name: 'own', version: '1' });
    await own.connect(new StreamableHTTPClientTransport(url));
    assert.notEqual((await own.callTool({ name: 'read_project', arguments: {} })).isError, true);
    assert.equal(borrows.at(-1), `Bearer ${OWN}`);
    await own.close();
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    await new Promise<void>((resolve, reject) => backend.close(e => e ? reject(e) : resolve()));
  }
});

test('credentials: the machine\'s own connection refuses to start on a non-loopback bind', async () => {
  // A fresh module registry, because the check runs once at import.
  process.env.NAUCTO_CREDENTIALS = credentials;
  process.env.HOST = '0.0.0.0';
  process.env.NAUCTO_BACKEND_URL = 'http://127.0.0.1:1';
  await assert.rejects(
    async () => {
      const specifier = new URL('../src/server.js', import.meta.url).href;
      await import(`${specifier}?public=${Date.now()}`);
    },
    /loopback/,
  );
});
