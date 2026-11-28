import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  type Context, designSfx, netPermissionExpectation, netPermissionRows, operationSchema, netReferencedPaths, netUndeclaredUsages,
  saveSchema, reachable, resolveFlags, varyPattern,
} from '../src/native.js';

function context(): Context {
  const pixels = '0'.repeat(128 * 128).split('');
  pixels[8] = '3';
  return {
    palette: [], code: [], samples: [], instruments: {}, patterns: {}, songs: {}, sfx: {},
    sheets: [{ id: '0', name: 'sprites', width: 128, height: 128, base: 0, pixels: pixels.join('') }],
    maps: [{ id: '0', name: 'map', width: 8, height: 4, tiles: [1, 2, 0, 0, 0, 0, 0, 0, ...new Array(24).fill(0)] }],
  };
}

test('connectivity cannot cross walls or start outside the map', () => {
  assert.equal(reachable([[true, false, true]], [0, 0], [2, 0]), false);
  assert.equal(reachable([[true, true], [false, true]], [0, 0], [1, 1]), true);
});

test('AI saves cannot smuggle approval or unknown editing commands', () => {
  const base = { revision: 1, operations: [{ kind: 'code', fileId: 'main', before: '', after: 'print(1)' }] };
  assert.equal(saveSchema.safeParse(base).success, true);
  assert.equal(saveSchema.safeParse({ ...base, approved: true }).success, false);
  assert.equal(saveSchema.safeParse({ ...base, operations: [{ kind: 'applyYjsUpdate', data: 'x' }] }).success, false);
});

test('a working save holds only the project: no catalog, lock or level notes', () => {
  const tiles = { kind: 'tiles', mapId: '0', changes: [{ x: 0, y: 0, before: 0, sprite: 3 }] };
  assert.equal(operationSchema.safeParse(tiles).success, true);
  assert.equal(operationSchema.safeParse({ ...tiles, changes: [{ x: 0, y: 0, before: 0, assetId: 'grass' }] }).success, false);
  assert.equal(operationSchema.safeParse({ kind: 'catalog', before: null, after: null }).success, false);
  const map = { kind: 'create_map', id: '7b1e4c1c-6f1e-4b8e-9b3c-2f7a7e1d9c11', name: 'Cave', width: 2, height: 1, sprites: [3, 0] };
  assert.equal(operationSchema.safeParse(map).success, true);
  assert.equal(operationSchema.safeParse({ ...map, description: 'x', profile: 'platformer' }).success, false);
});

test('SFX designs stay in range and give distinct variations', () => {
  const { variations } = designSfx('laser', 'zap', { duration: 1, pitch: 30 - 30, brightness: 0.4, intensity: 1, variations: 3 });
  assert.equal(variations.length, 3);
  assert.ok(variations.every(v => v.pattern.notes.every(n => n.pitch >= 0 && n.pitch <= 127 && n.step + n.length <= v.pattern.steps)));
  assert.notDeepEqual(variations[0]!.pattern.notes.map(n => n.pitch), variations[1]!.pattern.notes.map(n => n.pitch));
  assert.equal(variations[0]!.instrument.filter.type, 'lp');
});

test('pattern variations keep notes on the grid', () => {
  const source = { steps: 16, notes: [{ step: 0, pitch: 60, length: 1, instrument: 'i', volume: 1 }, { step: 4, pitch: 67, length: 2, instrument: 'i', volume: 1 }] };
  assert.deepEqual(varyPattern(source, 'invert', 0, 'v').pattern.notes.map(n => n.pitch), [67, 60]);
  assert.deepEqual(varyPattern(source, 'retrograde', 0, 'v').pattern.notes.map(n => n.step), [15, 10]);
  assert.equal(varyPattern(source, 'transpose', 100, 'v').pattern.notes.length, 0);
});

test('a path takes the permissions of the nearest ancestor that declares any', () => {
  const declared = new Map([['players', 0], ['players.score', 1]]);
  assert.equal(resolveFlags(declared, 'players.score'), 1, 'its own declaration wins');
  assert.equal(resolveFlags(declared, 'players.name'), 0, 'the ancestor closes the rest');
  assert.equal(resolveFlags(new Map(), 'anything'), null, 'unconfigured is open, not denied');
  // A root entry of 0 closes the whole table; reading it as "unset" would open it instead.
  assert.equal(resolveFlags(new Map([['', 0]]), 'deep.down.here'), 0);
});

test('the declared table says who may reach a path', () => {
  const rows = netPermissionRows({
    ...context(),
    netPermissions: {
      'players.score': { flags: 1 },
      'secrets': { flags: 0 },
    },
  });
  const byPath = Object.fromEntries(rows.map(row => [row['path'], row]));
  assert.deepEqual(
    { read: byPath['players.score']!['clientRead'], write: byPath['players.score']!['clientWrite'] },
    { read: true, write: false },
  );
  assert.equal(byPath['secrets']!['clientRead'], false);
  assert.equal(byPath['secrets']!['clientWrite'], false);
});

test('a declaration nothing in the code mentions is worth pointing out', () => {
  const c: Context = {
    ...context(),
    code: [{ id: 'main', name: 'main', text: 'net.state.players.score = 1\nnet.on("players.score", go)' }],
    netPermissions: { 'players.score': { flags: 3 }, 'room.theme': { flags: 3 } },
  };
  assert.deepEqual([...netReferencedPaths(c)].sort(), ['players', 'players.score']);
  const rows = netPermissionRows(c);
  assert.equal(rows.find(r => r['path'] === 'players.score')!['referencedInCode'], true);
  assert.equal(rows.find(r => r['path'] === 'room.theme')!['referencedInCode'], false);
});

test('a declaration the host would ignore is reported as malformed, not as private', () => {
  // `netPermissionsOf` stores whatever `flags` is and the resolver skips anything that is not a
  // number, so a malformed entry resolves as unconfigured — which is open. Reporting "private"
  // here would be a confident answer about a boundary that is not in force.
  const rows = netPermissionRows({ ...context(), netPermissions: { secrets: { flags: 'x' } as never } });
  assert.equal(rows[0]!['invalid'], true);
  assert.equal(rows[0]!['ownFlags'], null);
  assert.equal(rows[0]!['clientRead'], true, 'unconfigured is open, which is what the host does');
  assert.equal(rows[0]!['clientWrite'], true);
});

test('a path declared without a rule inherits, and is not malformed', () => {
  const rows = netPermissionRows({ ...context(), netPermissions: { players: { flags: 1 }, 'players.score': {} } });
  const score = rows.find(r => r['path'] === 'players.score')!;
  assert.equal(score['invalid'], false);
  assert.equal(score['inheritedFrom'], 'players');
  assert.equal(score['clientWrite'], false);
});

test('a net rule is named as the NET tab names it, and a value it cannot hold is refused', () => {
  const op = (extra: object) => operationSchema.safeParse({ kind: 'net_permissions', path: 'players.score', ...extra }).success;
  assert.equal(op({ clientWrite: false }), true);
  assert.equal(op({ inherit: true }), true);
  assert.equal(op({ path: '', clientWrite: false }), true, 'the root rule');
  // The document holds no starting value: accepting one would be dropping it in silence.
  assert.equal(op({ clientWrite: false, default: 0 }), false);
  for (const path of ['players..score', '.a', 'a b', 'room.__netobj__.q']) assert.equal(op({ path, clientWrite: false }), false, path);
});

test('a declaration inside the lock/queue branch is not reported at all', () => {
  const rows = netPermissionRows({
    ...context(),
    netPermissions: { 'room.__netobj__.q': { flags: 0 }, 'room': { flags: 3 } },
  });
  assert.deepEqual(rows.map(r => r['path']), ['room']);
});

test('a nested declaration does not leave its parents looking undeclared', () => {
  const rows = netPermissionRows({
    ...context(),
    code: [{ id: 'main', name: 'main', text: 'net.state.players.score = 1' }],
    netPermissions: { 'players.score': { flags: 1 } },
  });
  assert.deepEqual(rows.map((row) => row['path']), ['players.score']);
  assert.deepEqual(netUndeclaredUsages({
    ...context(),
    code: [{ id: 'main', name: 'main', text: 'net.state.players.score = 1' }],
    netPermissions: { 'players.score': { flags: 1 } },
  }), [], 'players is implied by players.score, so it is not undeclared');
  // A path with nothing above it really is undeclared.
  assert.deepEqual(netUndeclaredUsages({
    ...context(),
    code: [{ id: 'main', name: 'main', text: 'net.state.room.theme = 1' }],
    netPermissions: { 'players.score': { flags: 1 } },
  }), ['room', 'room.theme']);
});

test('a row says which ancestor is closing it', () => {
  const rows = netPermissionRows({ ...context(), netPermissions: { players: { flags: 0 }, 'players.score': { flags: 3 } } });
  const score = rows.find(r => r['path'] === 'players.score')!;
  assert.equal(score['inheritedFrom'], null, 'it declares its own');
  const name = netPermissionRows({ ...context(), netPermissions: { players: { flags: 0 } } })[0]!;
  assert.equal(name['clientRead'], false);
});

test('a declaration carries what it expects to find, so a change to it is a conflict and not an overwrite', () => {
  // The Backend refuses a net_permissions operation with no expectation. Filling it in from the
  // state the proposal was written against is what makes that safe rather than merely strict: a
  // colleague who changes the declaration in the meantime is a conflict, not a silent overwrite.
  const c: Context = { ...context(), netPermissions: { 'players.score': { flags: 3 } } };
  assert.deepEqual(netPermissionExpectation(c, 'players.score'), { flags: 3 });

  // A path that declares nothing expects nothing.
  assert.equal(netPermissionExpectation(c, 'players.other'), null);
  // A malformed entry stores no flags, so the host resolves it as unconfigured; expecting a
  // declaration there would be believing one the engine does not read.
  assert.equal(netPermissionExpectation({ ...c, netPermissions: { bad: { flags: 'x' } as never } }, 'bad'), null);

  // And the model can still state its own, which is what a revert does.
  const parsed = operationSchema.parse({ kind: 'net_permissions', path: 'players.score', remove: true, expect: { flags: 3 } });
  assert.equal(parsed.kind, 'net_permissions');
  assert.deepEqual(parsed.kind === 'net_permissions' ? parsed.expect : undefined, { flags: 3 });
});

test('AI code saves enforce the 1 MiB byte limit', () => {
  const propose = (operations: unknown[], extra: object = {}) => saveSchema.safeParse({ revision: 1, operations, ...extra });
  const code = (after: string) => ({ kind: 'code', fileId: 'main', before: '', after });
  // Several hundred kilobytes of code, where a hundred thousand characters used to be the ceiling.
  assert.equal(propose([code('-- line\n'.repeat(60000))]).success, true);
  assert.equal(propose([code('a'.repeat(1024 * 1024))]).success, true);
  assert.equal(propose([code('a'.repeat(1024 * 1024 + 1))]).success, false);
  // Counted in bytes, not characters.
  assert.equal(propose([code('é'.repeat(600000))]).success, false);
  // Nor is a proposal held to a hundred operations, or a sheet edit to 65,536 pixels.
  const many = Array.from({ length: 150 }, (_, i) => ({ kind: 'net_permissions', path: `p${i}`, clientRead: true, clientWrite: false, expect: null }));
  assert.equal(propose(many).success, true);
  const pixels = { kind: 'pixels', sheetId: '0', changes: Array.from({ length: 70000 }, (_, i) => ({ x: i % 256, y: Math.floor(i / 256) % 256, before: 0, after: 1 })) };
  assert.equal(propose([pixels]).success, true);
});
