import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decodePng } from './png.js';
import { sendState } from './backend.js';
import { openState } from '@naucto/engine/headless';
import { state } from './project.js';

const token = `naucto_at_${'f'.repeat(64)}`;
const project = '00000000-0000-4000-8000-000000000099';
const snapshot = state(game => {
  const sheet = game.sheets[0]!;
  for (let frame = 0; frame < 16; frame++) {
    const x = (frame % 4) * 8, y = Math.floor(frame / 4) * 8;
    for (let py = 0; py < 8; py++) for (let px = 0; px < 8; px++) sheet.setPixel(x + px, y + py, (frame % 15) + 1);
  }
});

test('render_sheet makes a numbered animation contact sheet with timing metadata', async () => {
  const backend = createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/ai/mcp/connection') { res.end(JSON.stringify({ projectId: project, userId: project, name: 'Animation', expiresAt: null })); return; }
    if (req.url === '/ai/mcp/workspace?source=draft') { sendState(res, snapshot, 1); return; }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve));
  let handler: RequestListener;
  const server = createServer((req, res) => handler(req, res));
  const { port: backendPort } = backend.address() as { port: number };
  process.env.NAUCTO_BACKEND_URL = `http://127.0.0.1:${backendPort}`;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  process.env.NAUCTO_MCP_HOSTS = `127.0.0.1:${port}`;
  handler = (await import('../src/server.js')).app;
  const client = new Client({ name: 'animation-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (arguments_: Record<string, unknown>) => {
      const response = await client.callTool({ name: 'render_sheet', arguments: arguments_ });
      assert.notEqual(response.isError, true);
      const blocks = response.content as { type: string; data?: string; text?: string }[];
      const image = blocks.find(block => block.type === 'image') as { data: string };
      const text = blocks.find(block => block.type === 'text') as { text: string };
      return { image: decodePng(Buffer.from(image.data, 'base64')), meta: JSON.parse(text.text) as Record<string, unknown> };
    };
    const opened = openState(snapshot);
    const sheetId = opened.game.sheets[0]!.id;
    opened.close();
    const normal = await call({ sheetId, x: 0, y: 0, width: 8, height: 8, scale: 4 });
    assert.equal(normal.meta.firstSprite !== undefined, true);
    const frames = Array.from({ length: 16 }, (_, index) => ({ x: (index % 4) * 8, y: Math.floor(index / 4) * 8, duration: index + 1 }));
    const contact = await call({ sheetId, width: 8, height: 8, scale: 16, frames });
    assert.equal(contact.meta.width, 8);
    assert.equal(contact.meta.height, 8);
    assert.equal(contact.meta.totalDuration, 136);
    assert.equal((contact.meta.frames as Record<string, unknown>[]).length, 16);
    assert.ok(contact.image.width <= 1024 && contact.image.height <= 1024);
    assert.equal((contact.meta.frames as Record<string, unknown>[])[0]!.index, 1);
    assert.equal((contact.meta.frames as Record<string, unknown>[])[15]!.duration, 16);
  } finally {
    await client.close();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => backend.close(() => resolve()))]);
  }
});
