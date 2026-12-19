import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserAvailable } from './preview-support.js';
import { captureGame, captureSchema, contactSheet, validateCapture } from '../src/capture.js';
import { compareShots } from '../src/comparison.js';
import { state } from './project.js';

const skip = !browserAvailable;

test('captures reject oversized, missing and out-of-order frames before launching Chromium', () => {
  assert.throws(() => captureSchema.parse({ frames: Array(13).fill(1) }));
  for (const frames of [[2, 1], [1, 1], [1, 3]]) {
    assert.throws(() => validateCapture(captureSchema.parse({ frames }), 2), /increasing/);
  }
  assert.throws(() => validateCapture(captureSchema.parse({ frames: [1, 2, 3, 4, 5], scale: 3, layout: 'strip' }), 5), /wide/);
});

test('WebGL returns real, palette-correct frames with the held inputs and the first Lua error', { skip }, async () => {
  const snapshot = state(game => {
    game.setPaletteColour(2, '#123456');
    game.setPaletteColour(3, '#998844');
    game.setFileText(game.files[0]!.id, `
function _draw()
  if sys.frame() == 3 then error("done") end
  gfx.clear(input.held("right") and 3 or 2)
end`);
  });
  const capture = captureSchema.parse({ frames: [1, 2, 3] });
  const result = await captureGame(snapshot, { frames: 4, held: [{ action: 'right', from: 2, to: 2 }], capture });
  assert.equal(result.error?.phase, 'draw');
  assert.equal(result.frames, 2);
  assert.deepEqual(result.shots.map(shot => [shot.frame, shot.pixels.subarray(0, 4).toString('hex')]), [[1, '123456ff'], [2, '998844ff']]);
  assert.ok(contactSheet(result.shots, capture).width > 640);
  const first = result.shots[0]!;
  assert.equal(compareShots([first], [first]).changes[0]!.changedPixels, 0);
  const pixels = Buffer.from(first.pixels);
  pixels[4 * (320 * 5 + 13)] = 0;
  assert.deepEqual(compareShots([first], [{ ...first, pixels }]).changes[0]!.bounds, { x: 13, y: 5, width: 1, height: 1 });
});

test('WebGL and headless agree on seeded inputs, watch values and goal frames', { skip }, async () => {
  const { runGame } = await import('../src/runner.js');
  const snapshot = state(game => game.setFileText(game.files[0]!.id, `
    print = nil
    x = 0
    function _update() x = x + (input.held("right") and 1 or -1) end
    function _draw() gfx.clear(1) end
  `));
  const options = { frames: 24, held: [], profile: true, scenario: {
    seed: 7, watch: ['x'], playtest: { actions: ['left', 'right'], interval: 4, goal: 'sys.frame() == 17' },
  } };
  const run = await runGame(snapshot, { ...options, draws: 0 });
  const result = await captureGame(snapshot, { ...options, capture: captureSchema.parse({ frames: [17, 18] }) });
  assert.equal(result.error, null);
  assert.deepEqual(result.shots.map(shot => shot.frame), [17]);
  assert.equal(result.profile?.frames, 17);
  assert.deepEqual(result.metrics, run.metrics);
  assert.deepEqual(result.playtest, run.playtest);
});
