import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openState } from '@naucto/engine/headless';
import { state } from './project.js';

type Answer = Record<string, unknown>;

/** The Backend as the service sees it: a draft and its base, moved by revision, beside the user's save. */
const token = `naucto_at_${'e'.repeat(64)}`;
const project = '00000000-0000-4000-8000-000000000005';
const start = state(game => game.setFileText(game.files[0]!.id, 'function _update()\nend'));
const held = { draft: start, base: start, latest: start, revision: 1 };
let handler: RequestListener;
const backend = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  if (req.url === '/ai/mcp/connection') { res.end(JSON.stringify({ projectId: project, userId: project, name: 'Cave', expiresAt: null })); return; }
  if (req.method === 'GET' && req.url?.startsWith('/ai/mcp/workspace')) {
    const source = (new URL(req.url, 'http://x').searchParams.get('source') ?? 'draft') as 'draft' | 'base' | 'latest';
    res.end(JSON.stringify({ source, revision: held.revision, snapshot: held[source], updatedAt: null }));
    return;
  }
  const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString()) as { revision: number; snapshot: string; base?: string };
  assert.equal(req.url, '/ai/mcp/workspace');
  if (body.revision !== held.revision) { res.statusCode = 409; res.end(JSON.stringify({ message: 'AI save changed' })); return; }
  held.draft = body.snapshot; if (body.base) held.base = body.base; held.revision++;
  res.end(JSON.stringify({ source: 'draft', revision: held.revision, snapshot: held.draft, updatedAt: null }));
});
const server = createServer((req, res) => handler(req, res));
const client = new Client({ name: 'save-test', version: '1' });

test.before(async () => {
  backend.listen(0, '127.0.0.1'); server.listen(0, '127.0.0.1');
  await Promise.all([once(backend, 'listening'), once(server, 'listening')]);
  const port = (of: typeof server) => (of.address() as { port: number }).port;
  process.env.NAUCTO_BACKEND_URL = `http://127.0.0.1:${port(backend)}`;
  process.env.NAUCTO_MCP_HOSTS = `127.0.0.1:${port(server)}`;
  handler = (await import('../src/server.js')).app;
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port(server)}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
});
test.after(async () => {
  await client.close();
  await Promise.all([server, backend].map(each => new Promise(resolve => each.close(resolve))));
});

const raw = (name: string, args: Answer = {}) => client.callTool({ name, arguments: args });
async function call(name: string, args: Answer = {}): Promise<Answer> {
  const response = await raw(name, args);
  assert.notEqual(response.isError, true, `${name}: ${JSON.stringify(response.content)}`);
  return JSON.parse((response.content as { type: string; text: string }[]).find(block => block.type === 'text')!.text) as Answer;
}
async function refused(name: string, args: Answer, why: RegExp): Promise<void> {
  const before = held.revision;
  const response = await raw(name, args);
  assert.equal(response.isError, true, `${name} should be refused`);
  assert.match((response.content as { text: string }[])[0]!.text, why);
  assert.equal(held.revision, before, 'a refused edit writes nothing');
}
const draft = <T>(read: (game: ReturnType<typeof openState>['game']) => T): T => { const open = openState(held.draft); try { return read(open.game); } finally { open.close(); } };
const main = draft(game => game.files[0]!.id);

test('code is searched, edited in place, checked and run', async () => {
  const written = await call('write_code', { fileId: 'helper', name: 'helper', text: 'function double(n)\n  return n * 2\nend' });
  assert.equal(written.syntaxError, null);
  assert.equal('snapshot' in written, false, 'writes must not flood the model with the save');
  await call('edit_code', { fileId: 'helper', edits: [{ find: 'n * 2', replace: 'n + n' }] });
  assert.match(String((await call('read_code', { fileId: 'helper' })).text), /n \+ n/);
  await refused('edit_code', { fileId: 'helper', edits: [{ find: 'n', replace: 'm' }] }, /times/);
  await refused('edit_code', { fileId: 'helper', edits: [{ find: 'double', replace: 'twice' }, { find: 'absent', replace: '' }] }, /Edit 2: not found/);
  assert.deepEqual(((await call('search_code', { query: 'DOUBLE', ignoreCase: true })).matches as Answer[]).map(match => [match.file, match.line]), [['helper', 1]]);
  const broken = await call('edit_code', { fileId: 'helper', edits: [{ find: 'return', replace: 'retrun' }] });
  assert.equal((broken.syntaxError as Answer).line, 2);
  assert.deepEqual(((await call('check_code')).files as Answer[]).map(file => file.syntaxError === null), [true, false]);
  await call('edit_code', { fileId: 'helper', edits: [{ find: 'retrun', replace: 'return' }] });
  await call('write_code', { fileId: main, text: 'function _update()\n  if input.held("right") then print(double(sys.frame())) end\nend\nfunction _draw() gfx.clear(2) end' });
  const run = await call('run_game', { frames: 5, hold: [{ action: 'right', from: 2, to: 3 }] });
  assert.equal(run.error, null);
  assert.deepEqual((run.console as Answer[]).map(line => line.text), ['4', '6']);
  assert.deepEqual(run.drawn, [{ op: 'clear', args: [2] }]);
  await refused('run_game', { frames: 2, hold: [{ action: 'fly', from: 1, to: 1 }] }, /No control named fly/);
  const many = await call('run_multiplayer', { frames: 5, players: [{ hold: [{ action: 'right', from: 2, to: 2 }] }, { start: 3 }] });
  assert.deepEqual((many.players as Answer[]).map(player => [player.frames, (player.console as Answer[]).map(line => line.text)]), [[5, ['4']], [3, []]]);
  await refused('run_multiplayer', { players: [{ hold: [{ action: 'fly', from: 1, to: 1 }] }, {}] }, /No control named fly/);
  await refused('run_multiplayer', { players: [{ start: 5, leave: 5 }, {}] }, /leaves after/);
  assert.match(String(((await call('run_game', { frames: 2, source: 'latest' })).console as Answer[]).length), /0/);
});

test('sheets, flags, the palette and maps are edited by the engine\'s rules', async () => {
  const made = await call('create_sheet', { name: 'extra', width: 64, height: 64 });
  await call('write_flags', { changes: [{ sprite: made.firstSprite, bits: [0, 3] }] });
  assert.deepEqual((await call('read_flags', { sheetId: made.sheetId as string })).sprites, [{ sprite: made.firstSprite, bits: [0, 3] }]);
  await call('write_palette', { colours: [{ index: 3, hex: '#ABCDEF' }] });
  assert.equal(draft(game => game.palette[3]), '#abcdef');
  const first = draft(game => game.sheets[0]!.id);
  await refused('update_sheet', { sheetId: first, width: 64 }, /renumber/);
  await refused('remove_sheet', { sheetId: first }, /last sheet/);
  await call('update_sheet', { sheetId: made.sheetId, name: 'heroes', height: 128 });
  assert.deepEqual(draft(game => { const sheet = game.sheets.at(-1)!; return [sheet.name, sheet.height, sheet.getFlag(made.firstSprite as number)]; }), ['heroes', 128, 0b1001]);
  await refused('write_flags', { changes: [{ sprite: 60000, bits: [] }] }, /No sprite/);
  const map = await call('create_map', { name: 'cave', width: 2, height: 2, sprites: [1, 0, 0, 2] });
  await call('write_flags', { changes: [{ sprite: 2, bits: [1] }] });
  assert.deepEqual([(await call('render_map', { mapId: map.mapId, flag: 1 })).flagged, (await call('render_map', { mapId: map.mapId, flag: 2 })).flagged], [1, 0]);
  await call('update_map', { mapId: map.mapId, name: 'deep cave', width: 4 });
  assert.deepEqual(draft(game => { const held = game.maps.at(-1)!; return [held.name, held.width, held.getTile(0, 0), held.getTile(1, 1)]; }), ['deep cave', 4, 1, 2]);
  await refused('create_map', { name: 'x', width: 2, height: 2, sprites: [1] }, /4 cells/);
  await call('remove_map', { mapId: map.mapId });
  await refused('remove_map', { mapId: draft(game => game.maps[0]!.id) }, /at least one/);
  await call('remove_sheet', { sheetId: made.sheetId });
});

test('controls are read and written, names checked by the engine', async () => {
  const { controls } = await call('write_controls', { changes: [
    { do: 'add', name: 'dash', label: 'Dash', inputs: ['key:0:k', 'pad:x'] },
    { do: 'update', name: 'dash', newName: 'sprint', plug: ['key:1:l'], unplug: ['pad:x'] },
    { do: 'order', names: ['sprint'] },
  ] });
  assert.deepEqual((controls as Answer[])[0], { name: 'sprint', label: 'Dash', description: '', inputs: ['key:0:k', 'key:1:l'] });
  await refused('write_controls', { changes: [{ do: 'add', name: 'sprint' }] }, /taken/);
  await refused('write_controls', { changes: [{ do: 'add', name: 'Bad Name' }] }, /format/);
  await refused('write_controls', { changes: [{ do: 'add', name: 'ok', inputs: ['mouse:1'] }] }, /no input/);
  await refused('write_controls', { changes: [{ do: 'remove', name: 'sprint' }, { do: 'remove', name: 'nobody' }] }, /No control named nobody/);
  assert.ok(((await call('read_controls')).controls as Answer[]).some(control => control.name === 'sprint'));
});

test('multiplayer rules are edited all or none, a right left out kept as it applies', async () => {
  const table = await call('write_net_permissions', { changes: [{ path: '', clientWrite: false }, { path: 'players.input', clientWrite: true }, { path: 'room', inherit: true }, { path: 'chat', clientRead: false }] });
  assert.deepEqual((table.declarations as Answer[]).map(row => [row.path, row.clientRead, row.clientWrite]), [['chat', false, false], ['players.input', true, true], ['room', true, false]]);
  await refused('write_net_permissions', { changes: [{ path: 'new', clientWrite: true }, { path: 'nowhere', remove: true }] }, /Nothing is declared/);
  await refused('write_net_permissions', { changes: [{ path: 'a', clientWrite: true }, { path: 'a', inherit: true }] }, /same path/);
  assert.deepEqual((await call('read_net_permissions')).root, { clientRead: true, clientWrite: false, own: true });
});

test('a sound keeps its tracks through a read and a write, and goes when nothing plays it', async () => {
  const note = { step: 0, pitch: 60, length: 1, instrument: 'lead', volume: 1 };
  await call('write_sound', { category: 'MUSIC', slot: 4, draft: { instruments: [{ id: 'lead' }], patterns: [{ id: 'p', notes: [note] }, { id: 'q', notes: [note] }], song: { name: 'two', tracks: ['a', 'b'], blocks: [{ pattern: 'p', start: 0 }, { pattern: 'q', start: 0, track: 1 }] } } });
  const slot = await call('read_sound_slot', { category: 'MUSIC', slot: 4 });
  await call('write_sound', { category: 'MUSIC', slot: 5, draft: slot });
  assert.deepEqual(draft(game => game.getSongs().get('5')!.tracks), ['a', 'b']);
  await refused('remove_sound', { part: 'instruments', id: 'lead' }, /patterns:p/);
  await refused('remove_sound', { part: 'patterns', id: 'p' }, /songs:4/);
  for (const id of ['4', '5']) await call('remove_sound', { part: 'songs', id });
  await call('remove_sound', { part: 'patterns', id: 'q' });
  await refused('remove_sound', { part: 'samples', id: 'none' }, /No samples none/);
});

test('what changed is told as the Diff lists it', async () => {
  const all = await call('list_changes');
  const editors = new Set((all.changes as Answer[]).map(change => change.editor));
  assert.deepEqual([...editors].sort(), ['art', 'code', 'game', 'net', 'sound']);
  const game = (await call('list_changes', { editor: 'game' })).changes as Answer[];
  assert.ok(game.some(change => change.action === 'sprint' && change.kind === 'NEW'));
  const code = (await call('list_changes', { editor: 'code' })).changes as Answer[];
  assert.ok(code.some(change => String(change.diff ?? '').includes('+  if input.held')));
});

test('a write is taken back, and not once something else moved the draft', async () => {
  const before = held.draft;
  await call('write_palette', { colours: [{ index: 5, hex: '#111111' }] });
  await call('write_palette', { colours: [{ index: 5, hex: '#222222' }] });
  await call('undo_last_write');
  assert.equal(draft(game => game.palette[5]), '#111111');
  await call('undo_last_write');
  assert.equal(held.draft, before);
  await call('write_palette', { colours: [{ index: 5, hex: '#333333' }] });
  held.revision += 1; // a review, in the editor
  await refused('undo_last_write', {}, /Nothing to undo/);
});

test('the user\'s later edits are merged in, conflicts asked about first', async () => {
  held.latest = state(game => {
    game.maps[0]!.setTile(3, 3, 9);
    game.setPaletteColour(3, '#010101');
  }, held.base);
  const compared = await call('compare_saves');
  assert.equal(compared.mergeable, true);
  assert.deepEqual((compared.conflicts as Answer[]).map(conflict => conflict.key), ['palette#3']);
  assert.equal((compared.theirs as Answer).total, 2);
  const asked = await call('merge_latest_save', { revision: held.revision, latestHash: compared.latestHash });
  assert.equal(asked.merged, false);
  const merged = await call('merge_latest_save', { revision: held.revision, latestHash: compared.latestHash, resolutions: { 'palette#3': 'latest' } });
  assert.equal(merged.merged, true);
  assert.equal(held.base, held.latest, 'the base moves to the latest user save');
  assert.deepEqual(draft(game => [game.maps[0]!.getTile(3, 3), game.palette[3], game.files.some(file => file.name === 'helper')]), [9, '#010101', true]);
  const base = held.base;
  await call('reset_draft', { discard: true });
  assert.equal((await call('list_changes')).total, 0);
  await call('undo_last_write');
  assert.equal(draft(game => game.files.some(file => file.name === 'helper')), true);
  assert.equal(held.base, base);
});

test('a batch or a whole save names the revision it read', async () => {
  const text = draft(game => game.files[0]!.text.toString());
  await call('save_project', { revision: held.revision, operations: [{ kind: 'code', fileId: main, before: text, after: 'return 2' }] });
  await refused('save_project', { revision: 1, operations: [{ kind: 'code', fileId: main, before: 'return 2', after: 'x' }] }, /read it again/);
  await refused('save_project', { revision: held.revision, operations: [{ kind: 'code', fileId: main, before: 'stale', after: 'x' }] }, /changed/);
  await refused('save_project', { revision: held.revision, snapshot: Buffer.from('nonsense').toString('base64') }, /./);
  assert.equal(openState(held.latest).game.files.some(file => file.name === 'helper'), false, 'the user\'s save never moved');
});

test('the reference comes with the engine, searched by words', async () => {
  const found = await call('search_engine_docs', { query: 'draw sprite' });
  assert.equal((found.functions as Answer[])[0]!.name, 'gfx.draw_sprite');
  assert.ok((found.pages as Answer[]).length > 0);
  const entry = await call('read_engine_doc', { name: 'gfx.draw_sprite' });
  assert.ok((entry.params as Answer[]).length >= 3);
  assert.equal(JSON.stringify(entry).includes('<code>'), false, 'text, not the site\'s markup');
  const index = await call('read_engine_doc');
  await call('read_engine_doc', { name: ((index.pages as Answer[])[2]!).slug as string });
});

test('a sound is listed by what changes in it, and not at all where nothing does', async () => {
  await call('write_instruments', { instruments: [{ id: 'harp', duty: 0.5, volume: 0.8 }] });
  held.base = held.draft; held.revision++;
  const listed = async () => (await call('list_changes', { editor: 'sound' })).changes as Answer[];
  await call('write_instruments', { instruments: [{ volume: 0.8, id: 'harp', duty: 0.5 }] });
  assert.deepEqual(await listed(), [], 'written anew as it was');
  await call('write_instruments', { instruments: [{ id: 'harp', duty: 0.25, volume: 0.8 }] });
  assert.deepEqual((await listed()).map(each => [each.setting, each.before, each.after]), [['duty', 0.5, 0.25]]);
});

test('undo never goes back past a review', async () => {
  await call('write_code', { fileId: 'undoA', name: 'undoA', text: 'a = 1' });
  // A person's review moves the save on.
  held.base = held.draft; held.revision++;
  await call('write_code', { fileId: 'undoB', name: 'undoB', text: 'b = 1' });
  assert.equal((await call('undo_last_write')).undoable, 0);
  assert.equal(draft(game => game.files.some(file => file.id === 'undoA')), true);
  await refused('undo_last_write', {}, /Nothing to undo/);
});

test('two states of different revisions are never compared', async () => {
  // The save moves on after each of the first two answers: whichever state comes first is of an older one.
  let moves = 2;
  const moving = (key: 'base' | 'draft') => {
    let value = held[key];
    Object.defineProperty(held, key, { configurable: true, enumerable: true, set(next: string) { value = next; },
      get() { if (moves > 0) { moves--; held.revision++; } return value; } });
    return () => Object.defineProperty(held, key, { configurable: true, enumerable: true, writable: true, value });
  };
  const restore = [moving('base'), moving('draft')];
  try {
    assert.equal((await call('list_changes')).revision, held.revision);
    assert.equal(moves, 0);
  } finally { for (const each of restore) each(); }
});

test('the README lists every tool, and which of them write', async () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const listed = new Map([...readme.matchAll(/^\| `(\w+)` \| (👁️|✏️) \|/gmu)].map(([, name, mark]) => [name, mark]));
  const { tools } = await client.listTools();
  assert.deepEqual([...listed.keys()].sort(), tools.map(tool => tool.name).sort());
  assert.ok(readme.includes(`${tools.length} tools.`));
  // Choosing a game is remembered, and writes nothing of it.
  for (const { name, annotations } of tools) if (name !== 'use_project') assert.equal(listed.get(name), annotations?.readOnlyHint ? '👁️' : '✏️', name);
});
