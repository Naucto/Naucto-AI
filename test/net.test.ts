import assert from 'node:assert/strict';
import { test } from 'node:test';
import { netReferencedPaths, netTable } from '../src/net.js';
import { netChangeSchema } from '../src/tools/net.js';
import { game } from './project.js';

test('the declared table says who may reach a path, and where that comes from', () => {
  const table = netTable(game(open => {
    open.setFileText(open.files[0]!.id, 'net.state.players.score = 1\nnet.state.room.door = 2');
    open.setNetPermission('players', 1);
    open.declareNetPath('players.score');
    open.setNetPermission('secrets', 0);
    open.setNetPermission('locks.__netobj__.q', 0);
  }));
  assert.deepEqual(table.declarations, [
    { path: 'players', clientRead: true, clientWrite: false, own: true, inheritedFrom: null, referencedInCode: true },
    { path: 'players.score', clientRead: true, clientWrite: false, own: false, inheritedFrom: 'players', referencedInCode: true },
    { path: 'secrets', clientRead: false, clientWrite: false, own: true, inheritedFrom: null, referencedInCode: false },
  ]);
  assert.deepEqual(table.root, { clientRead: true, clientWrite: true, own: false }, 'no rule anywhere is open');
  assert.deepEqual(table.usedButUndeclared, ['room.door']);
});

test('paths are found in the code with their ancestors', () => {
  assert.deepEqual([...netReferencedPaths(['net.state.players.score = 1', 'net.on("players.score", go)'])].sort(), ['players', 'players.score']);
});

test('a change names a path as the NET tab does, and does exactly one thing', () => {
  const ok = (extra: object) => netChangeSchema.safeParse({ path: 'players.score', ...extra }).success;
  assert.equal(ok({ clientWrite: false }), true);
  assert.equal(ok({ inherit: true }), true);
  assert.equal(ok({ path: '', clientWrite: false }), true, 'the root rule');
  assert.equal(ok({}), false);
  assert.equal(ok({ clientRead: true, remove: true }), false);
  // The document holds no starting value: accepting one would be dropping it in silence.
  assert.equal(ok({ clientWrite: false, default: 0 }), false);
  for (const path of ['players..score', '.a', 'a b', 'room.__netobj__.q']) assert.equal(ok({ path, clientWrite: false }), false, path);
});
