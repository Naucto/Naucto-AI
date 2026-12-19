import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parameterCombinations, simulateBatch } from '../src/simulation.js';
import { state } from './project.js';

test('simulation expands bounded parameter combinations and aggregates metrics', async () => {
  assert.equal(parameterCombinations({ A: [1, 2], B: [true, false] }).length, 4);
  const snapshot = state(game => game.setFileText(game.files[0]!.id, 'x = 0\nfunction _update() x = (A or 0) + 1 end'));
  const result = await simulateBatch(snapshot, { cases: parameterCombinations({ A: [1, 2] }), frames: 2, watch: ['x'], seconds: 3 });
  assert.deepEqual(result.failures, []);
  assert.equal(result.total, 2);
  assert.equal(result.completed, 2);
  assert.equal(result.aggregate.x?.samples, 4);
});

test('simulation keeps reproducible failure rows and skips over frame budget', async () => {
  const snapshot = state(game => game.setFileText(game.files[0]!.id, 'function _update() error("broken") end'));
  const result = await simulateBatch(snapshot, { cases: Array.from({ length: 32 }, (_, index) => ({ seed: index })), frames: 3600, seconds: 3 });
  assert.ok(result.failures.length > 0);
  assert.equal(result.failures[0]!.index, 0);
  assert.ok(result.skipped.length > 0);
});

test('mixed watches use only numeric samples and see game globals with common names', async () => {
  const snapshot = state(game => game.setFileText(game.files[0]!.id, 'values = 0'));
  const cases = [{ setup: 'values = false' }, { setup: 'values = 10' }, { setup: 'values = 20' }];
  const result = await simulateBatch(snapshot, { cases, frames: 2, watch: ['values'] });
  assert.deepEqual(result.aggregate.values, { samples: 6, numericSamples: 4, min: 10, max: 20, mean: 15, last: 20 });
});

test('parallel cases have fresh game state, deterministic ordering and one outcome vote per match', async () => {
  const game = state(game => game.setFileText(game.files[0]!.id, 'score=0\nfunction _update() score = score + 1 end'));
  const cases = parameterCombinations({ side: [1, 2], bonus: [true, false] }).flatMap(item => [{ ...item, seed: 1 }, { ...item, seed: 2 }]);
  const progress = { finished: 0, failed: 0 };
  const result = await simulateBatch(game, {
    cases, frames: 10, watch: ['score'], groupBy: ['side'], outcome: 'bonus and side or 0', stopWhen: 'score == side',
  }, { control: new AbortController(), progress });
  assert.deepEqual(progress, { finished: 8, failed: 0 });
  assert.equal(result.groups.length, 2);
  assert.deepEqual(result.groups[1]!.outcomes, [{ value: 2, count: 2, percent: 50 }, { value: 0, count: 2, percent: 50 }]);
  assert.deepEqual(result.results.map(row => row.index), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(result.results.map(row => row.stoppedAt), [1, 1, 1, 1, 2, 2, 2, 2]);
});

test('batch cancellation, ownership, expiry by revision and job quotas are enforced', async () => {
  const { startBatch, readBatch } = await import('../src/batches.js');
  const snapshot = state();
  const request = { cases: [{}, {}], frames: 7200 };
  const { report } = startBatch('project:a', 1, snapshot, request);
  assert.throws(() => readBatch('project:b', 1, report.jobId, true), /unavailable/);
  assert.throws(() => startBatch('project:a', 1, snapshot, request), /limit/);
  assert.equal(readBatch('project:a', 1, report.jobId, true).report.status, 'cancelled');
  const again = startBatch('project:a', 1, snapshot, request);
  assert.throws(() => readBatch('project:a', 2, again.report.jobId), /stale/);
  assert.equal(readBatch('project:a', 1, again.report.jobId).report.status, 'cancelled');
});

test('skipping the draw callback is explicit and scoped to the batch', async () => {
  const game = state(game => game.setFileText(game.files[0]!.id, 'n=0\nfunction _draw() n=n+1 end\nfunction _scanline(y) if y==0 then n=n+1 end end'));
  const cases = [{ seed: 3 }], watch = ['n'];
  const fast = await simulateBatch(game, { cases, frames: 3, watch, skipDraw: true });
  const normal = await simulateBatch(game, { cases, frames: 3, watch });
  assert.equal(fast.aggregate.n?.last, 0);
  assert.equal(normal.aggregate.n?.last, 4);
});

test('failed playtests preserve case inputs and stay out of aggregated wins', async () => {
  const snapshot = state(game => game.setFileText(game.files[0]!.id, 'x=0 function _update() if mobile then x=x+1 end end'));
  const result = await simulateBatch(snapshot, {
    cases: [{ parameters: { mobile: false }, seed: 82 }, { parameters: { mobile: true }, seed: 83 }],
    frames: 10, outcome: 'x', playtest: { actions: ['right'], interval: 2, progress: ['x'], stuckFrames: 3, goal: 'x == 6' },
  });
  assert.equal(result.completed, 1);
  assert.equal(result.failureCount, 1);
  assert.equal(result.failures[0]?.seed, 82);
  assert.equal(result.failures[0]?.playtest?.reason, 'stalled');
  assert.equal(result.failures[0]?.playtest?.recentInputs?.length, 2);
  assert.deepEqual(result.groups[0]?.outcomes, [{ value: 6, count: 1, percent: 100 }]);
});
