import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openState } from '@naucto/engine/headless';
import { readWrite, sendState } from './backend.js';
import { state } from './project.js';
import { browserAvailable, toolAvailable } from './preview-support.js';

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
    sendState(res, held[source], held.revision);
    return;
  }
  assert.equal(req.url, '/ai/mcp/workspace');
  const body = await readWrite(req);
  if (body.revision !== held.revision) { res.statusCode = 409; res.end(JSON.stringify({ message: 'AI save changed' })); return; }
  held.draft = body.draft; if (body.base) held.base = body.base; held.revision++;
  res.end(JSON.stringify({ revision: held.revision, updatedAt: null }));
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
  assert.deepEqual(await call('run_game', { frames: 5, detail: 'normal', hold: [{ action: 'right', from: 2, to: 3 }] }), run);
  const runSummary = await call('run_game', { frames: 5, detail: 'summary', hold: [{ action: 'right', from: 2, to: 3 }] });
  assert.equal(runSummary.error, null);
  assert.deepEqual(runSummary.console, run.console);
  assert.deepEqual(runSummary.drawCounts, { clear: 1 });
  assert.equal('drawn' in runSummary, false, 'summary omits the draw list');
  await refused('run_game', { frames: 2, hold: [{ action: 'fly', from: 1, to: 1 }] }, /No control named fly/);
  const many = await call('run_multiplayer', { frames: 5, players: [{ hold: [{ action: 'right', from: 2, to: 2 }] }, { start: 3 }] });
  assert.deepEqual((many.players as Answer[]).map(player => [player.frames, (player.console as Answer[]).map(line => line.text)]), [[5, ['4']], [3, []]]);
  const manySummary = await call('run_multiplayer', { frames: 5, detail: 'summary', players: [{ hold: [{ action: 'right', from: 2, to: 2 }] }, { start: 3 }] });
  assert.deepEqual((manySummary.players as Answer[]).map(player => [player.frames, player.role, player.id]), [[5, null, null], [3, null, null]]);
  assert.equal(manySummary.divergenceCount, 0);
  assert.deepEqual(manySummary.events, []);
  assert.equal((manySummary.players as Answer[])[0]!.state, undefined, 'summary omits multiplayer state payloads');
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
  const soundNormal = await call('read_sound', { ids: ['p', 'q'] });
  const soundSummary = await call('read_sound', { ids: ['p', 'q'], detail: 'summary' });
  assert.deepEqual(soundSummary.patterns, { count: 2, ids: ['p', 'q'] });
  assert.equal((soundSummary.patterns as Answer).notes, undefined, 'sound summary omits pattern payloads');
  assert.equal((soundNormal.patterns as Answer).p !== undefined, true, 'normal sound read keeps pattern payloads');
  const rendered = await call('render_sound', { source: { category: 'MUSIC', slot: 4 }, detail: 'summary' });
  assert.equal(typeof rendered.seconds, 'number');
  assert.equal(typeof rendered.writtenNotes, 'number');
  assert.ok(Array.isArray(rendered.warnings));
  await refused('remove_sound', { part: 'instruments', id: 'lead' }, /patterns:p/);
  await refused('remove_sound', { part: 'patterns', id: 'p' }, /songs:4/);
  for (const id of ['4', '5']) await call('remove_sound', { part: 'songs', id });
  await call('remove_sound', { part: 'patterns', id: 'q' });
  await refused('remove_sound', { part: 'samples', id: 'none' }, /No samples none/);
});

test('what changed is told as the Diff lists it', async () => {
  const normalProject = await call('read_project');
  const summaryProject = await call('read_project', { detail: 'summary' });
  const counts = summaryProject.counts as Answer;
  assert.deepEqual(counts, {
    code: (normalProject.code as Answer[]).length,
    sheets: (normalProject.sheets as Answer[]).length,
    maps: (normalProject.maps as Answer[]).length,
    controls: (normalProject.controls as string[]).length,
    instruments: (normalProject.instruments as string[]).length,
    patterns: (normalProject.patterns as string[]).length,
    songs: Object.keys(normalProject.songs as Answer).length,
    sfx: Object.keys(normalProject.sfx as Answer).length,
    samples: (normalProject.samples as string[]).length,
  });
  const normalSave = await call('read_save');
  const summarySave = await call('read_save', { detail: 'summary' });
  assert.equal(summarySave.source, normalSave.source);
  assert.equal(summarySave.revision, normalSave.revision);
  assert.equal('snapshot' in summarySave, false);
  const saveBytes = Buffer.from(normalSave.snapshot as string, 'base64');
  assert.equal(summarySave.bytes, saveBytes.length);
  assert.equal(summarySave.snapshotHash, createHash('sha256').update(saveBytes).digest('hex'));

  const all = await call('list_changes');
  const editors = new Set((all.changes as Answer[]).map(change => change.editor));
  assert.deepEqual([...editors].sort(), ['art', 'code', 'game', 'net', 'sound']);
  const allSummary = await call('list_changes', { detail: 'summary' });
  assert.equal(allSummary.total, all.total);
  assert.ok(Object.keys(allSummary.byEditor as Answer).length >= 2);
  assert.ok(Object.keys(allSummary.byContainer as Answer).length >= 1);
  const game = (await call('list_changes', { editor: 'game' })).changes as Answer[];
  assert.ok(game.some(change => change.action === 'sprint' && change.kind === 'NEW'));
  const code = (await call('list_changes', { editor: 'code' })).changes as Answer[];
  assert.ok(code.some(change => String(change.diff ?? '').includes('+  if input.held')));
  const codeSummary = await call('list_changes', { editor: 'code', detail: 'summary' });
  assert.equal(codeSummary.total, code.length);
  assert.equal((codeSummary.byEditor as Answer).code, codeSummary.total);
  assert.ok(Object.keys(codeSummary.byContainer as Answer).length >= 1);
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
  const comparedSummary = await call('compare_saves', { detail: 'summary' });
  assert.equal(comparedSummary.conflictCount, (compared.conflicts as Answer[]).length);
  assert.equal((comparedSummary.yours as Answer).total, (compared.yours as Answer).total);
  assert.equal((comparedSummary.theirs as Answer).total, (compared.theirs as Answer).total);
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
  const validOperation = { kind: 'code', fileId: main, before: 'return 2', after: 'return 3' };
  await refused('save_project', { revision: held.revision }, /exactly one/);
  await refused('save_project', { revision: held.revision, snapshot: 'x', operations: [validOperation] }, /exactly one/);
  await refused('save_project', { revision: held.revision, snapshot: 'x', patches: ['not-used'] }, /exactly one/);
  await refused('save_project', { revision: held.revision, operations: [validOperation], patches: ['not-used'] }, /exactly one/);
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

test('art summaries preview compact patches and checked batches', async () => {
  const sheetId = (await call('create_sheet', { name: 'summary-art', width: 64, height: 64 })).sheetId as string;
  const rows = Array.from({ length: 16 }, () => '123456789abcdef1');

  const normal = await call('draw_sprite', { sheetId, x: 0, y: 0, rows });
  const normalOp = normal.operation as Answer;
  assert.ok(Array.isArray(normal.rows));
  const first = await call('draw_sprite', { sheetId, x: 0, y: 0, rows, detail: 'summary' });
  assert.deepEqual([first.width, first.height, first.changedPixels], [16, 16, 256]);
  assert.equal(typeof first.patchId, 'string');
  assert.equal('rows' in first, false);

  const second = await call('draw_sprite', { sheetId, x: 16, y: 0, rows, detail: 'summary' });
  const revision = first.revision as number;
  assert.equal(second.revision, revision);
  const patchBytes = Buffer.byteLength(JSON.stringify({ revision, patches: [first.patchId] }));
  const operationBytes = Buffer.byteLength(JSON.stringify({ revision, operations: [normalOp] }));
  assert.ok(patchBytes < operationBytes / 100, `patch request ${patchBytes} bytes, operation request ${operationBytes} bytes`);
  assert.ok(JSON.stringify(first).length < JSON.stringify(normal).length / 50);
  await call('save_project', { revision, patches: [first.patchId, second.patchId] });
  await refused('save_project', { revision: held.revision, patches: [first.patchId] }, /preview it again/);

  const readNormal = await call('read_sprite', { sheetId, x: 0, y: 0, width: 16, height: 16 });
  const readSummary = await call('read_sprite', { sheetId, x: 0, y: 0, width: 16, height: 16, detail: 'summary' });
  assert.deepEqual(readNormal.rows, rows);
  assert.equal('rows' in readSummary, false);
  assert.equal((readSummary.stats as Answer).size, '16×16');
  const region = await call('read_sheet_region', { sheetId, x: 0, y: 0, width: 16, height: 16, detail: 'summary' });
  assert.equal('pixels' in region, false);
  const compared = await call('compare_sprites', { detail: 'summary', candidates: [
    { label: 'filled', source: { sheetId, x: 0, y: 0, width: 16, height: 16 } },
    { label: 'copy', source: { sheetId, x: 16, y: 0, width: 16, height: 16 } },
  ] });
  assert.equal('rows' in (compared[0] as Answer), false);
  assert.equal((compared[0] as Answer).size, '16×16');

  const standalone = await call('draw_sprite', { rows: ['12', '34'], detail: 'summary' });
  assert.equal(standalone.patchId, undefined);
  assert.match(String(standalone.notice), /sheet/);
  const noop = await call('draw_sprite', { sheetId, x: 0, y: 0, rows, detail: 'summary' });
  assert.deepEqual([noop.changedPixels, noop.patchId], [0, null]);
  const source = { sheetId, x: 0, y: 0, width: 16, height: 16 };
  const steps = [{ op: 'flip', axis: 'horizontal' }];
  const unchanged = await call('transform_sprite', { source, steps: [...steps, ...steps], detail: 'summary' });
  assert.deepEqual([unchanged.changedPixels, unchanged.patchId], [0, null]);
  const rotated = await call('transform_sprite', { source: { ...source, width: 8 }, steps: [{ op: 'rotate', quarterTurns: 1 }], detail: 'summary' });
  assert.deepEqual([rotated.width, rotated.height, rotated.patchId], [16, 8, undefined]);
  const transformNormal = await call('transform_sprite', { source, steps });
  assert.ok(Array.isArray(transformNormal.rows));
  const transformSummary = await call('transform_sprite', { source, steps, detail: 'summary' });
  assert.equal(typeof transformSummary.patchId, 'string');
  assert.equal(transformSummary.changedPixels, 224);
  assert.equal(draft(game => game.sheets.find(sheet => sheet.id === sheetId)!.getPixel(0, 0)), 1);
  const current = held.revision;
  const { patchId } = transformSummary;
  const overlap = await call('draw_sprite', { sheetId, x: 1, y: 0, rows: ['1'], detail: 'summary' });
  await refused('save_project', { revision: current, patches: [patchId, patchId] }, /only once/);
  await refused('save_project', { revision: current, patches: [patchId, overlap.patchId] }, /Two operations/);
  await refused('save_project', { revision: current, patches: [patchId, 'unknown-patch-id'] }, /preview it again/);
  await refused('save_project', { revision, patches: [patchId] }, /read it again/);
  await call('save_project', { revision: current, patches: [patchId] });
  assert.deepEqual((await call('read_sprite', source)).rows, transformNormal.rows);
  await call('undo_last_write');
  assert.deepEqual((await call('read_sprite', source)).rows, rows);
});

test('one preview batch can change a file, map and sprite and undo all three', async () => {
  const { mapId } = await call('create_map', { name: 'preview', width: 10, height: 10 });
  const { sheetId } = await call('create_sheet', { name: 'tiles', width: 64, height: 64 });
  const fileId = 'layout';
  await call('write_code', { fileId, text: 'local wall = 0\nreturn wall' });
  const found = await call('search_code', { query: 'WALL', ignoreCase: true, detail: 'summary' });
  assert.deepEqual(found, { total: 2, files: [{ fileId, file: fileId, count: 2, firstLines: [1, 2] }] });
  const { draft: before, revision } = held;
  const code = await call('edit_code', { fileId, edits: [{ find: '= 0', replace: '= 7' }], preview: true });
  assert.equal(code.syntaxError, null);
  const pixels = await call('draw_sprite', { sheetId, rows: ['ff'], detail: 'summary' });
  const bounds = { width: 8, height: 8 };
  const target = { mapId, x: 1, y: 1, solid: 7 };
  const layout = { ...bounds, profile: 'platformer', seed: 1 };
  assert.ok(Array.isArray((await call('draft_level', layout)).roles));
  const tiles = await call('draft_level', { ...layout, target, detail: 'summary' });
  assert.deepEqual([tiles.changedTiles, tiles.roles, tiles.revision], [8, undefined, revision]);
  await refused('draft_level', { ...layout, target: { ...target, x: 3 } }, /outside the map/);
  assert.deepEqual([held.revision, held.draft], [revision, before]);
  await call('save_project', { revision, patches: [code.patchId, tiles.patchId, pixels.patchId] });
  assert.equal(held.revision, revision + 1);
  assert.equal((await call('read_code', { fileId })).text, 'local wall = 7\nreturn wall');
  assert.deepEqual((await call('read_sprite', { sheetId, x: 0, y: 0, width: 2, height: 1 })).rows, ['ff']);
  const region = { mapId, x: 1, y: 1, ...bounds };
  const normal = await call('read_map_region', region);
  const summary = await call('read_map_region', { ...region, detail: 'summary' });
  assert.deepEqual((normal.tiles as number[]).slice(-8), Array(8).fill(7));
  assert.deepEqual([summary.placedTiles, summary.contentHash, summary.tiles], [8, normal.contentHash, undefined]);
  assert.equal((await call('draft_level', { ...layout, target })).patchId, null);
  await call('undo_last_write');
  assert.equal(held.draft, before);
});

test('temporary scenarios, batch metrics and the live debugger never write a save', async () => {
  const snapshot = state(game => game.setFileText(game.files[0]!.id, `
function _init() score = 0 end
function _update()
  score = score + (bonus or 1)
  if input.held("right") then score = score + 10 end
end
function _draw() gfx.clear(2) end`));
  const original = held.draft;
  held.draft = snapshot;
  const revision = held.revision;
  try {
    const run = await call('run_game', { setup: 'score = 4', watch: ['score'], stopWhen: 'score == 9', frames: 100, detail: 'summary' });
    assert.deepEqual([run.frames, run.stoppedAt, run.console], [5, 5, []]);
    assert.deepEqual((run.metrics as Answer).score, { samples: 5, last: 9, mean: 7, min: 5, max: 9 });
    const batch = await call('simulate_batch', { parameters: { bonus: [2, 3] }, frames: 4, watch: ['score'] });
    assert.deepEqual([batch.total, batch.completed, batch.failures, batch.results], [2, 2, [], undefined]);
    assert.equal(((batch.aggregate as Answer).score as Answer).mean, 6.25);
    await refused('simulate_batch', { parameters: { bonus: [1, 2], slot: Array(17).fill(1) } }, /32-case/);
    const start = await call('debug_session', { action: 'start', frames: 2, watch: ['score'], hold: [{ action: 'right', from: 1, to: 2 }] });
    const sessionId = start.sessionId;
    try {
      assert.equal(((start.metrics as Answer).score as Answer).last, 22);
      const stepped = await call('debug_session', { action: 'step', sessionId, frames: 4 });
      assert.equal(stepped.frames, 6);
      assert.equal(((stepped.metrics as Answer).score as Answer).last, 26);
    } finally { await call('debug_session', { action: 'stop', sessionId }); }
    await refused('debug_session', { action: 'step', sessionId }, /unavailable/);
    assert.deepEqual([held.revision, held.draft], [revision, snapshot]);
    const second = await call('debug_session', { action: 'start' });
    held.revision++;
    await refused('debug_session', { action: 'step', sessionId: second.sessionId }, /Draft changed/);
  } finally { held.draft = original; }
});

test('sound links are readable across authenticated requests only for the current revision', async () => {
  const result = await raw('render_sound', { audio: true, source: { as: 'SFX', draft: {
    instruments: [{ id: 'bell' }], patterns: [{ id: 'chime', notes: [{ step: 0, pitch: 60, length: 1, instrument: 'bell', volume: 1 }] }],
  } } });
  assert.notEqual(result.isError, true, JSON.stringify(result.content).slice(0, 140));
  const link = (result.content as Answer[]).find(block => block.type === 'resource_link')!;
  const uri = String(link.uri);
  const data = (await client.readResource({ uri })).contents[0]!;
  assert.equal(data.mimeType, 'audio/wav');
  assert.ok('blob' in data);
  assert.equal(Buffer.from(String(data.blob), 'base64').toString('ascii', 0, 4), 'RIFF');
  held.revision++;
  await assert.rejects(client.readResource({ uri }), /stale/);
});

test('network simulation returns delivery statistics even with compact output', async () => {
  const result = await call('run_multiplayer', { frames: 3, players: [{}, {}], detail: 'summary', network: { latencyFrames: 3, packetLoss: 0.1, seed: 1 } });
  assert.deepEqual(result.network, { sent: 0, delivered: 0, dropped: 0, pending: 0 });
  await refused('run_multiplayer', { players: [{}, {}], network: { outages: [{ from: 4, to: 2 }] } }, /outage/);
});

test('compare_runs matches input frames and returns a visual diff over HTTP', { skip: !browserAvailable }, async () => {
  const previous = { ...held };
  try {
    held.base = state(game => game.setFileText(game.files[0]!.id, 'function _draw() gfx.clear(2) end'));
    held.draft = state(game => game.setFileText(game.files[0]!.id, 'function _draw() gfx.clear(input.held("right") and 3 or 2) end'));
    const result = await raw('compare_runs', { frames: [1, 2], hold: [{ action: 'right', from: 2, to: 2 }], watch: ['sys.frame()'] });
    const blocks = result.content as Answer[];
    assert.notEqual(result.isError, true, String(blocks[0]!.text));
    assert.ok(blocks.some(block => block.type === 'image' && block.mimeType === 'image/png'));
    const report = JSON.parse(String(blocks.find(block => block.type === 'text')!.text));
    assert.deepEqual(report.before.metrics, report.after.metrics);
    assert.deepEqual(report.stateChanges, []);
    assert.deepEqual(report.unmatched, []);
    assert.equal(report.colors[0].frame, 2);
    assert.equal(report.colors[0].addedCount, 1);
    assert.equal(report.colors[0].removedCount, 1);
    assert.ok(Number.isFinite(report.meanTickDeltaMs));
    assert.deepEqual(report.changes, [
      { frame: 1, changedPixels: 0, percent: 0, bounds: null },
      { frame: 2, changedPixels: 57600, percent: 100, bounds: { x: 0, y: 0, width: 320, height: 180 } },
    ]);
    assert.equal(held.revision, previous.revision);
  } finally { Object.assign(held, previous); }
});

test('one run returns the selected frames, watch metrics and a readable video over HTTP', { skip: !browserAvailable || !toolAvailable('ffmpeg') }, async () => {
  const previous = { ...held };
  try {
    held.draft = start;
    const result = await raw('run_game', {
      frames: 6, detail: 'summary', watch: ['sys.frame()'], stopWhen: 'sys.frame() == 3',
      capture: { frames: [1, 3, 5] }, record: { audio: false },
    });
    const blocks = result.content as Answer[];
    assert.notEqual(result.isError, true, String(blocks[0]!.text));
    const report = JSON.parse(String(blocks.find(block => block.type === 'text')!.text));
    assert.equal(report.stoppedAt, 3);
    assert.deepEqual(report.captured, [1, 3]);
    assert.deepEqual(report.metrics['sys.frame()'], { samples: 3, last: 3, min: 1, max: 3, mean: 2 });
    assert.ok(blocks.some(block => block.type === 'image'));
    const uri = String(blocks.find(block => block.type === 'resource_link')!.uri);
    const video = (await client.readResource({ uri })).contents[0]!;
    assert.equal(video.mimeType, 'video/mp4');
    assert.ok('blob' in video);
    assert.equal(Buffer.from(String(video.blob), 'base64').toString('ascii', 4, 8), 'ftyp');
    assert.equal(held.revision, previous.revision);
  } finally { Object.assign(held, previous); }
});

test('background simulation exposes scoped JSON results for a parameter and seed grid', async () => {
  const previous = { ...held };
  try {
    held.draft = start;
    const job = await call('simulate_batch', {
      action: 'start', parameters: { p: [1, 2], q: [0, 1] }, seeds: Array.from({ length: 10 }, (_, i) => i + 1),
      frames: 3, groupBy: ['p'], setup: 'winner = p + q', outcome: 'winner', watch: ['sys.frame()'],
    });
    assert.equal(job.total, 40);
    let response: Answer[] = [], status = job;
    for (let attempt = 0; attempt < 120 && status.status === 'running'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      response = (await raw('simulate_batch', { action: 'status', jobId: job.jobId })).content as Answer[];
      status = JSON.parse(String(response[0]!.text));
    }
    assert.equal(status.status, 'complete');
    assert.equal(status.finished, 40);
    assert.equal(status.groupCount, 2);
    assert.equal(status.results, undefined);
    const uri = String(response.find(block => block.type === 'resource_link')!.uri);
    const report = (await client.readResource({ uri })).contents[0]!;
    assert.equal(report.mimeType, 'application/json');
    assert.ok('blob' in report);
    const full = JSON.parse(Buffer.from(String(report.blob), 'base64').toString());
    assert.equal(full.results.length, 40);
    assert.deepEqual(full.results[39].parameters, { p: 2, q: 1 });
    assert.equal(full.results[39].seed, 10);
    assert.deepEqual(full.groups[0].outcomes, [{ value: 1, count: 10, percent: 50 }, { value: 2, count: 10, percent: 50 }]);
    held.revision++;
    await refused('simulate_batch', { action: 'status', jobId: job.jobId }, /stale/);
    await assert.rejects(client.readResource({ uri }), /stale/);
  } finally { Object.assign(held, previous); }
});

test('debug checkpoints replay inputs, update watches and remove future branches', async () => {
  const previous = { ...held };
  let sessionId: unknown;
  try {
    held.draft = state(game => game.setFileText(game.files[0]!.id, `
x=0
function _update()
  x=x+1
  if input.held("right") then x=x+2 end
end
function _draw() gfx.clear(x%8) end`));
    const first = await call('debug_session', { action: 'start', frames: 3, watch: ['x'], stopWhen: 'x == 11', hold: [{ action: 'right', from: 2, to: 3 }] });
    sessionId = first.sessionId;
    const send = (action: string, extra: Answer = {}) => call('debug_session', { action, sessionId, ...extra });
    const value = (answer: Answer, name: string) => ((answer.metrics as Answer)[name] as Answer).last;
    assert.equal(value(first, 'x'), 7);
    await send('checkpoint', { checkpoint: 'before' });
    const next = await send('step', { frames: 6, hold: [{ action: 'right', from: 1, to: 1 }] });
    assert.equal(next.stoppedAt, 5);
    assert.equal(next.stopped, false);
    await send('checkpoint', { checkpoint: 'after' });
    const changed = await send('watch', { watch: ['x * 2'] });
    assert.equal(value(changed, 'x * 2'), 22);
    assert.equal(changed.frames, 5);
    const invalid = await send('watch', { watch: ['missing + 1'] });
    assert.ok(invalid.error);
    assert.equal(invalid.sessionPreserved, true);
    const rewind = await send('rewind', { checkpoint: 'before' });
    assert.equal(value(rewind, 'x * 2'), 14);
    assert.deepEqual(rewind.replayCheck, { compared: 0, differences: [] });
    await refused('debug_session', { action: 'rewind', checkpoint: 'after', sessionId }, /Unknown checkpoint/);
    const branch = await send('step', { frames: 2 });
    assert.equal(value(branch, 'x * 2'), 18);
    const single = await send('rewind', { frames: 1 });
    assert.equal(value(single, 'x * 2'), 16);
    assert.equal(held.revision, previous.revision);
  } finally {
    if (sessionId) await raw('debug_session', { action: 'stop', sessionId });
    Object.assign(held, previous);
  }
});

test('debugger WebGL replay returns a scoped PNG and preserves the live frame', { skip: !browserAvailable }, async () => {
  const previous = { ...held };
  let sessionId: unknown;
  try {
    held.draft = start;
    const first = await call('debug_session', { action: 'start', frames: 3, watch: ['sys.frame()'] });
    sessionId = first.sessionId;
    const capture = await raw('debug_session', { action: 'capture', sessionId, output: 'resource', capture: { frames: [1, 3] } });
    const blocks = capture.content as Answer[];
    assert.equal(blocks.some(block => block.type === 'image'), false);
    assert.deepEqual(JSON.parse(String(blocks[0]!.text)).captured, [1, 3]);
    assert.deepEqual(JSON.parse(String(blocks[0]!.text)).replayCheck, { compared: 1, differences: [] });
    const uri = String(blocks.find(block => block.type === 'resource_link')!.uri);
    const file = (await client.readResource({ uri })).contents[0]!;
    assert.equal(file.mimeType, 'image/png');
    assert.ok('blob' in file);
    assert.equal(Buffer.from(String(file.blob), 'base64').toString('ascii', 1, 4), 'PNG');
    assert.equal((await call('debug_session', { action: 'step', sessionId })).frames, 4);
  } finally {
    if (sessionId) await raw('debug_session', { action: 'stop', sessionId });
    Object.assign(held, previous);
  }
});

test('a scripted player can leave and rejoin with a new player ID', async () => {
  const previous = { ...held };
  try {
    held.draft = state(game => game.setFileText(game.files[0]!.id, `
function _update()
  if input.held("left") then net.host({max_players=2},function() end) end
  if input.held("right") then net.join(function() end) end
end`));
    const hit = (action: string, at: number) => ({ action, from: at, to: at });
    const players = [{ hold: [hit('left', 1)] }, { hold: [hit('right', 2), hit('right', 9)], disconnects: [{ from: 6, to: 9 }] }];
    const result = await call('run_multiplayer', { frames: 15, players });
    assert.deepEqual((result.events as Answer[]).map(event => [event.frame, event.what]), [[1, 'hosts'], [2, 'joins'], [6, 'leaves'], [9, 'joins']]);
    assert.equal((result.players as Answer[])[1]!.id, 3);
    await refused('run_multiplayer', { frames: 8, players }, /Disconnect windows/);
  } finally { Object.assign(held, previous); }
});

test('only replays selected failures from a large grid with their original case indexes', async () => {
  const previous = { ...held };
  try {
    held.draft = start;
    const params = { parameters: { p: [1, 2, 3, 4], stage: [1, 2] }, seeds: [11, 12, 13, 14, 15], frames: 2, watch: ['p', 'stage'], detail: 'normal' };
    const result = await call('simulate_batch', { ...params, only: [36, 1] });
    assert.deepEqual((result.results as Answer[]).map(row => [row.index, row.seed, row.parameters]), [[1, 12, { p: 1, stage: 1 }], [36, 12, { p: 4, stage: 2 }]]);
    await refused('simulate_batch', { ...params, only: [40] }, /inside the supplied grid/);
  } finally { Object.assign(held, previous); }
});

test('sprite and gameplay GIF links decode through the same authenticated resource endpoint', { skip: !toolAvailable('ffmpeg') || !browserAvailable }, async () => {
  const previous = { ...held };
  try {
    held.draft = start;
    const sheetId = draft(game => game.sheets[0]!.id);
    const results = [
      await raw('render_sheet', { sheetId, width: 8, height: 8, animated: true, frames: [{ x: 8, y: 0 }, { x: 16, y: 0, dx: 2 }] }),
      await raw('run_game', { frames: 10, record: { format: 'gif' } }),
    ];
    for (const result of results) {
      const blocks = result.content as Answer[];
      assert.notEqual(result.isError, true, String(blocks[0]!.text));
      assert.ok(blocks.some(block => block.type === 'image'));
      const uri = String(blocks.find(block => block.type === 'resource_link')!.uri);
      const file = (await client.readResource({ uri })).contents[0]!;
      assert.equal(file.mimeType, 'image/gif');
      assert.ok('blob' in file);
      assert.equal(Buffer.from(String(file.blob), 'base64').toString('ascii', 0, 3), 'GIF');
    }
    await refused('run_game', { frames: 181, record: { format: 'gif' } }, /limited to 180/);
  } finally { Object.assign(held, previous); }
});

test('a watch that changes the replayed state cannot silently replace the running game', async () => {
  const previous = { ...held };
  let sessionId: unknown;
  try {
    held.draft = state(game => game.setFileText(game.files[0]!.id, 'x = 0\nfunction _update() x = x + 1 end\nfunction bump() x = x + 1 return x end'));
    const first = await call('debug_session', { action: 'start', frames: 3, watch: ['x'] });
    sessionId = first.sessionId;
    const attempted = await call('debug_session', { action: 'watch', sessionId, watch: ['bump()', 'x'] });
    assert.deepEqual(attempted.replayCheck, { compared: 1, differences: ['x'] });
    assert.equal(attempted.sessionPreserved, true);
    const after = await call('debug_session', { action: 'step', sessionId });
    assert.equal(((after.metrics as Answer).x as Answer).last, 4);
  } finally {
    if (sessionId) await raw('debug_session', { action: 'stop', sessionId });
    Object.assign(held, previous);
  }
});

test('compare_runs exposes watch changes and frames missing after an early stop', { skip: !browserAvailable }, async () => {
  const previous = { ...held };
  try {
    held.base = state(game => game.setFileText(game.files[0]!.id, 'value = 1'));
    held.draft = state(game => game.setFileText(game.files[0]!.id, 'value = 2'));
    const report = await call('compare_runs', { frames: [1, 2], watch: ['value'], stopWhen: 'value == 1', output: 'resource' });
    assert.deepEqual(report.unmatched, [2]);
    const changes = report.stateChanges as Answer[];
    assert.equal(changes[0]!.expression, 'value');
    assert.equal((changes[0]!.before as Answer).last, 1);
    assert.equal((changes[0]!.after as Answer).last, 2);
  } finally { Object.assign(held, previous); }
});

test('the MCP validates automated controls and returns profile and playtest diagnostics in summaries', async () => {
  const previous = { ...held };
  try {
    held.draft = state(game => game.setFileText(game.files[0]!.id, `
      x = 0
      function _update() if input.held("right") then x = x + 1 end end
      function _draw() gfx.clear(1) end
    `));
    const playtest = { actions: ['right'], interval: 3, goal: 'x == 3' };
    const run = await call('run_game', { frames: 10, playtest, profile: true, detail: 'summary' });
    assert.equal(run.frames, 4);
    assert.equal((run.profile as Answer).frames, 4);
    assert.equal((run.playtest as Answer).reason, 'goal');
    const batch = await call('simulate_batch', { frames: 3, seeds: [9, 10], playtest });
    assert.equal(batch.failureCount, 2);
    assert.equal(((batch.failures as Answer[])[0]!.playtest as Answer).reason, 'goal-unreached');
    for (const name of ['run_game', 'simulate_batch']) {
      await refused(name, { playtest: { actions: ['unknown'] } }, /No control/);
      await refused(name, { playtest: { stuckFrames: 3 } }, /progress/);
    }
    assert.equal(held.revision, previous.revision);
  } finally { Object.assign(held, previous); }
});
