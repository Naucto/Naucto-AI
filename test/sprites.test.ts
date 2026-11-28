import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gridOfRows, mapGrid, paint, pixelOperation, sheetGrid, spriteStats, toRows, transform } from '../src/sprites.js';
import { game } from './project.js';

test('rows read and write palette indices, "." is transparent and "_" keeps', () => {
  const grid = gridOfRows(['.1', 'f.']);
  assert.deepEqual(grid.pixels, [0, 1, 15, 0]);
  assert.deepEqual(toRows(grid), ['.1', 'f.']);
  assert.deepEqual(paint(grid, ['_2'], 0, 1).pixels, [0, 1, 15, 2]);
  assert.throws(() => gridOfRows(['12', '1']), /same number/);
});

test('transforms turn, flip, shift, outline and mirror', () => {
  const l = gridOfRows(['1.', '1.', '11']);
  assert.deepEqual(toRows(transform(l, { op: 'rotate', quarterTurns: 1 })), ['111', '1..']);
  assert.deepEqual(toRows(transform(l, { op: 'rotate', quarterTurns: 3 })), ['..1', '111']);
  assert.deepEqual(toRows(transform(l, { op: 'flip', axis: 'horizontal' })), ['.1', '.1', '11']);
  assert.deepEqual(toRows(transform(l, { op: 'shift', dx: 1, dy: 0, wrap: true })), ['.1', '.1', '11']);
  assert.deepEqual(toRows(transform(gridOfRows(['...', '.1.', '...']), { op: 'outline', colour: 2, diagonal: false })), ['.2.', '212', '.2.']);
  assert.deepEqual(toRows(transform(gridOfRows(['12..']), { op: 'mirror', half: 'left' })), ['1221']);
  assert.deepEqual(toRows(transform(l, { op: 'recolor', map: { '1': 5 } })), ['5.', '5.', '55']);
});

test('drawing on the sheet becomes a pixels operation', () => {
  const sheet = game().sheets[0]!;
  const result = pixelOperation(sheet, 100, 100, gridOfRows(['77']));
  assert.deepEqual(result.operation?.changes, [{ x: 100, y: 100, before: 0, after: 7 }, { x: 101, y: 100, before: 0, after: 7 }]);
  assert.deepEqual(toRows(result.after), ['77']);
  assert.equal(pixelOperation(sheet, 0, 0, sheetGrid(sheet, 0, 0, 2, 2)).operation, null, 'no change, no operation');
});

test('maps are drawn from the sheet their sprite numbers point at', () => {
  const open = game(made => {
    made.addSheet('more', 64, 64, 'more');
    const more = made.sheets.at(-1)!;
    more.setPixel(8, 0, 3);
    made.maps[0]!.setTile(1, 0, more.base + 1);
  });
  const grid = mapGrid(open, open.maps[0]!, 0, 0, 2, 1);
  assert.equal(grid.width, 16);
  assert.equal(grid.pixels[8], 3);
  assert.equal(grid.pixels[0], 0, 'the empty cell stays transparent');
});

test('sprite numbers compare drafts beyond looking', () => {
  const stats = spriteStats(gridOfRows(['1..1', '....', '.11.']), gridOfRows(['1..1', '....', '....']));
  assert.equal(stats.opaquePercent, 33);
  assert.equal(stats.strayPixels, 2);
  assert.equal(stats.horizontalSymmetryPercent, 100);
  assert.equal(stats.samePixelsAsFirstPercent, 83);
});
