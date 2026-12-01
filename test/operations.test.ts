import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOperations, codeText, operationSchema, saveProjectSchema } from '../src/operations.js';
import { fileOf } from '../src/tools/shared.js';
import { game } from './project.js';

test('AI saves cannot smuggle approval or unknown editing commands', () => {
  const base = { revision: 1, operations: [{ kind: 'code', fileId: 'main', before: '', after: 'print(1)' }] };
  assert.equal(saveProjectSchema.safeParse(base).success, true);
  assert.equal(saveProjectSchema.safeParse({ ...base, approved: true }).success, false);
  for (const kind of ['applyYjsUpdate', 'catalog', 'net_permissions', 'sound']) assert.equal(operationSchema.safeParse({ kind, data: 'x' }).success, false, kind);
});

test('code is limited to 1 MiB, counted in bytes', () => {
  assert.equal(codeText.safeParse('a'.repeat(1024 * 1024)).success, true);
  assert.equal(codeText.safeParse('a'.repeat(1024 * 1024 + 1)).success, false);
  assert.equal(codeText.safeParse('é'.repeat(600000)).success, false);
});

test('a batch names what it expects, and is refused on the first mismatch', () => {
  const open = game();
  const sheetId = open.sheets[0]!.id, mapId = open.maps[0]!.id, fileId = open.files[0]!.id;
  const before = open.files[0]!.text.toString();
  applyOperations(open, [
    { kind: 'code', fileId, before, after: 'return 1' },
    { kind: 'pixels', sheetId, changes: [{ x: 60, y: 60, before: 0, after: 4 }] },
    { kind: 'tiles', mapId, changes: [{ x: 1, y: 1, before: 0, sprite: 7 }] },
  ], fileOf);
  assert.deepEqual([open.files[0]!.text.toString(), open.sheets[0]!.getPixel(60, 60), open.maps[0]!.getTile(1, 1)], ['return 1', 4, 7]);
  const refuse = (operation: Parameters<typeof applyOperations>[1][number], why: RegExp) => assert.throws(() => applyOperations(open, [operation], fileOf), why);
  refuse({ kind: 'code', fileId, before, after: 'x' }, /changed/);
  refuse({ kind: 'pixels', sheetId, changes: [{ x: 60, y: 60, before: 0, after: 1 }] }, /changed/);
  refuse({ kind: 'pixels', sheetId, changes: [{ x: 9999, y: 0, before: 0, after: 1 }] }, /outside/);
  refuse({ kind: 'tiles', mapId, changes: [{ x: 1, y: 1, before: 7, sprite: 1 }, { x: 1, y: 1, before: 7, sprite: 2 }] }, /Two operations/);
  refuse({ kind: 'tiles', mapId: 'none', changes: [{ x: 0, y: 0, before: 0, sprite: 1 }] }, /No map/);
});
