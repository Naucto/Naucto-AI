import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditableGame } from '@naucto/engine/headless';
import * as Y from 'yjs';
import { changeNetPermission } from '../src/apply.js';

function project(rules: Record<string, number | null>) {
  const game = new EditableGame(new Y.Doc());
  for (const [path, flags] of Object.entries(rules)) if (flags === null) game.declareNetPath(path); else game.setNetPermission(path, flags);
  const held = () => { const out: Record<string, number | null> = {}; game.netPermissions.forEach((rule, path) => { out[path] = rule.flags ?? null; }); return out; };
  return { game, held };
}

test('closing one right keeps the other as it applies, inherited included', () => {
  const { game, held } = project({ players: 1 });
  changeNetPermission(game, { path: 'players.score', clientRead: false });
  assert.deepEqual(held(), { players: 1, 'players.score': 0 }, 'write stays closed, as the parent had it');
  changeNetPermission(game, { path: 'room', clientWrite: false });
  assert.equal(held()['room'], 1, 'no rule anywhere is open');
  changeNetPermission(game, { path: '', clientWrite: false, clientRead: false });
  changeNetPermission(game, { path: 'chat', clientRead: true });
  assert.equal(held()['chat'], 1, 'the root rule is inherited too');
});

test('inherit drops a rule and keeps the path, or declares a new one', () => {
  const { game, held } = project({ '': 1, players: 0, 'players.score': 3 });
  changeNetPermission(game, { path: 'players', inherit: true });
  changeNetPermission(game, { path: 'room', inherit: true });
  changeNetPermission(game, { path: '', inherit: true });
  assert.deepEqual(held(), { players: null, 'players.score': 3, room: null });
});

test('remove drops a path and what is under it, not its neighbours', () => {
  const { game, held } = project({ players: 1, 'players.score': 3, playersOld: 2 });
  changeNetPermission(game, { path: 'players', remove: true });
  assert.deepEqual(held(), { playersOld: 2 });
  assert.throws(() => changeNetPermission(game, { path: 'players', remove: true }), /Nothing is declared/);
});

test('a change says exactly one thing', () => {
  const { game } = project({ a: 1 });
  assert.throws(() => changeNetPermission(game, { path: 'a' }), /exactly one/);
  assert.throws(() => changeNetPermission(game, { path: 'a', clientRead: true, remove: true }), /exactly one/);
});
