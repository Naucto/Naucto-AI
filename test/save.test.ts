import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decodeState, EditableGame, encodeState } from '@naucto/engine/headless';
import * as Y from 'yjs';

test('MCP edits its own save through the engine, keeps user saves isolated and merges locally', async () => {
  const token = `naucto_at_${'e'.repeat(64)}`;
  const project = '00000000-0000-4000-8000-000000000005';
  const start = new Y.Doc();
  const seeded = new EditableGame(start);
  seeded.seedDefaults();
  const file = seeded.files.find(held => held.name === 'main')!;
  seeded.transact(() => { file.text.delete(0, file.text.length); file.text.insert(0, 'base'); });
  const canonical = encodeState(start);
  let draft = canonical;
  let base = canonical;
  let revision = 1;
  const writes: { base?: string }[] = [];
  const backend = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    if (req.url === '/ai/mcp/connection') { res.end(JSON.stringify({ projectId: project, userId: project, name: 'Cave', expiresAt: null })); return; }
    if (req.method === 'GET' && req.url?.startsWith('/ai/mcp/workspace')) {
      const source = new URL(req.url, 'http://x').searchParams.get('source') ?? 'draft';
      const snapshot = source === 'latest' ? canonical : source === 'base' ? base : draft;
      res.end(JSON.stringify({ source, revision, snapshot, updatedAt: null }));
      return;
    }
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { revision: number; snapshot: string; base?: string };
    if (body.revision !== revision) { res.statusCode = 409; res.end(JSON.stringify({ message: 'AI save changed' })); return; }
    assert.equal(req.url, '/ai/mcp/workspace');
    draft = body.snapshot; if (body.base) base = body.base; revision++; writes.push({ base: body.base });
    res.end(JSON.stringify({ source: 'draft', revision, snapshot: draft, updatedAt: null }));
  }).listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const upstream = backend.address(); assert.ok(upstream && typeof upstream === 'object');
  process.env.NAUCTO_BACKEND_URL = `http://127.0.0.1:${upstream.port}`;
  let handler: RequestListener;
  const server = createServer((req, res) => handler(req, res)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  process.env.NAUCTO_MCP_HOSTS = `127.0.0.1:${address.port}`;
  const { app } = await import('../src/server.js');
  handler = app;
  const client = new Client({ name: 'save-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      assert.notEqual(response.isError, true, JSON.stringify(response.content));
      return JSON.parse((response.content as { text: string }[])[0]!.text) as Record<string, unknown>;
    };
    const firstWrite = await call('write_code', { fileId: file.id, text: 'AI code' });
    assert.equal('snapshot' in firstWrite || 'content' in firstWrite, false, 'writes must not flood the model with native sample bytes');
    await call('write_code', { fileId: 'helper', name: 'helper', text: 'return 1' });
    assert.equal((await call('read_code', { fileId: file.id })).text, 'AI code');
    assert.equal((await call('read_code', { fileId: file.id, source: 'latest' })).text, 'base');
    await call('write_pixels', { sheetId: '0', changes: [{ x: 0, y: 0, colour: 5 }] });
    await call('write_tiles', { mapId: '0', changes: [{ x: 1, y: 0, sprite: 2 }] });
    await call('write_sound', { category: 'SFX', slot: 0, draft: { instruments: [{ id: 'lead' }], patterns: [{ id: 'p', notes: [] }], samples: [{ id: 'pcm', data: 'AQID' }] } });
    const table = await call('write_net_permissions', { changes: [{ path: '', clientWrite: false }, { path: 'players.input', clientWrite: true }, { path: 'room', inherit: true }] });
    assert.equal(table.rootFlags, 1);
    assert.deepEqual((table.declarations as { path: string; clientWrite: boolean }[]).map(row => [row.path, row.clientWrite]), [['players.input', true], ['room', false]]);
    const before = revision;
    for (const changes of [
      [{ path: 'chat', clientWrite: true }, { path: 'nowhere', remove: true }],
      [{ path: 'chat', clientWrite: true }, { path: 'chat', inherit: true }],
      [{ path: 'room.__netobj__.q', clientWrite: true }],
    ]) assert.equal((await client.callTool({ name: 'write_net_permissions', arguments: { changes } })).isError, true);
    assert.equal(revision, before, 'a refused batch writes nothing');
    const net = await call('read_net_permissions', {});
    assert.deepEqual(net.root, { ownFlags: 1, clientRead: true, clientWrite: false });
    assert.equal((net.declarations as unknown[]).length, 2);
    // The same change as an operation, next to others in one save; a rule changed since is refused.
    const rule = (extra: object) => ({ revision, operations: [{ kind: 'net_permissions', path: 'players.input', ...extra }] });
    assert.equal((await client.callTool({ name: 'save_project', arguments: rule({ clientRead: false, expect: { flags: 1 } }) })).isError, true);
    await call('save_project', rule({ clientRead: false }));
    const saved = decodeState(draft);
    const game = new EditableGame(saved);
    assert.equal(game.sheets[0]!.getPixel(0, 0), 5); assert.equal(game.maps[0]!.getTile(1, 0), 2);
    assert.ok(game.getSfx().has('0'));
    assert.deepEqual([game.netPermissions.get('')?.flags, game.netPermissions.get('players.input')?.flags, game.netPermissions.get('room')?.flags], [1, 2, undefined]);
    assert.equal(game.getSamples().get('pcm'), 'AQID', 'samples keep the engine native base64-string format');
    saved.destroy();
    const compared = await call('compare_saves', {});
    assert.ok((compared.changes as { id: string }[]).some(change => change.id === 'code:helper'));
    assert.ok((compared.changes as { id: string }[]).some(change => change.id === 'network'));
    const merged = await call('merge_latest_save', { revision, latestHash: compared.latestHash });
    assert.equal(merged.merged, true);
    assert.equal(writes.at(-1)?.base, canonical, 'a merge moves the base to the latest user save');
    const context = await call('read_project', {});
    await call('save_project', { revision: context.revision, operations: [{ kind: 'code', fileId: file.id, before: 'AI code', after: 'AI code 2' }] });
    assert.equal((await call('read_code', { fileId: file.id })).text, 'AI code 2');
    const stale = await client.callTool({ name: 'save_project', arguments: { revision: 1, snapshot: canonical } });
    assert.equal(stale.isError, true);
    const user = decodeState(canonical);
    assert.equal(new EditableGame(user).files.find(held => held.name === 'main')!.text.toString(), 'base'); user.destroy();
  } finally {
    await client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => backend.close(() => resolve()));
    start.destroy();
  }
});
