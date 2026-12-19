import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Scenario, Observation } from '../src/scenario.js';
import { runGame } from '../src/runner.js';
import { state } from './project.js';

const runScenario = async (source: string, scenario: Scenario, frames = 4, profile = false) => {
  const snapshot = state(game => game.setFileText(game.files[0]!.id, source));
  const result = await runGame(snapshot, { frames, held: [], draws: 0, scenario, profile });
  assert.ok(result.metrics);
  return result as typeof result & Observation;
};

test('scenario harness seeds before init, runs setup after init, and returns bounded metrics', async () => {
  const result = await runScenario('x = 0\nfunction _init() x = 1 end\nfunction _update() x = x + 1 end', {
    seed: 7, setup: 'x = x + 10', watch: ['x'], stopWhen: 'x >= 12',
  });
  assert.deepEqual(result.metrics.x, { samples: 1, last: 12, min: 12, max: 12, mean: 12 });
  assert.equal(result.stoppedAt, 1);
  assert.deepEqual(result.console, []);
});

test('scenario random seeds are reproducible and markers never leak into console', async () => {
  const source = 'function _update() end';
  const first = await runScenario(source, { seed: 123, watch: ['math.random()'] }, 3);
  const second = await runScenario(source, { seed: 123, watch: ['math.random()'] }, 3);
  assert.equal(first.metrics['math.random()']?.samples, 3);
  assert.deepEqual(first.metrics, second.metrics);
  assert.deepEqual(first.console, []);
});

test('seeded game tabs and stage loads that reseed from the clock replay consistently', async () => {
  const script = 'first = math.random()\nfunction _init() math.randomseed(os.time()) value = math.random() end';
  const watches = ['first', 'value', 'os.time()', 'os.clock()'];
  const run = (seed: number) => runScenario(script, { seed, watch: watches }, 60);
  const a = await run(9), b = await run(9), c = await run(67);
  assert.deepEqual(a.metrics, b.metrics);
  assert.notEqual(a.metrics.first?.last, c.metrics.first?.last);
  assert.notEqual(a.metrics.value?.last, c.metrics.value?.last);
  assert.equal(a.metrics['os.time()']!.last, 1704067210);
  assert.equal(a.metrics['os.clock()']!.last, 1);
});

test('watches survive a replaced update, custom print and an overflowing console', async () => {
  const result = await runScenario(`
    local log = print
    print = nil
    x = 0
    function _update()
      x = 1
      _update = function() x = x + 1 end
    end
    function _draw() for i=1,250 do log(i) end end
  `, { watch: ['x', 'false', 'nil', '__proto__', 'x'], stopWhen: 'x == 2' });
  assert.equal(result.error, null);
  assert.equal(result.stoppedAt, 2);
  assert.equal(result.frames, 2);
  assert.equal(result.console.length, 100);
  assert.deepEqual(result.metrics.x, { samples: 2, min: 1, max: 2, mean: 1.5, last: 2 });
  assert.equal(result.metrics.false?.last, false);
  assert.equal(result.metrics.nil?.last, null);
  assert.equal(result.metrics.__proto__?.last, null);
});

test('generated player input is deterministic, releases between presses and stops at a goal', async () => {
  const source = 'x = 0; function _update() if input.held("right") then x = x + 1 end end';
  const options = { seed: 51, watch: ['x'], playtest: { actions: ['right'], interval: 3, goal: 'x == 3' } };
  const first = await runScenario(source, options, 12);
  assert.equal(first.playtest?.status, 'passed');
  assert.equal(first.playtest?.reason, 'goal');
  assert.equal(first.stoppedAt, 4);
  assert.equal(first.metrics.x?.last, 3);
  assert.deepEqual((await runScenario(source, options, 12)).playtest, first.playtest);
});

test('playtests distinguish stalls, unmet goals, assertions and Lua errors', async () => {
  const stalled = await runScenario('x = 42', { playtest: { progress: ['x'], stuckFrames: 2 } });
  assert.equal(stalled.playtest?.reason, 'stalled');
  assert.equal(stalled.playtest?.frame, 3);
  const timeout = await runScenario('', { playtest: { goal: 'false' } });
  assert.equal(timeout.playtest?.reason, 'goal-unreached');
  assert.equal(timeout.stoppedAt, null);
  const failed = await runScenario('', { playtest: { assertions: [{ name: 'in bounds', condition: 'sys.frame() < 3' }] } });
  assert.equal(failed.playtest?.assertion, 'in bounds');
  assert.equal(failed.stoppedAt, 3);
  const crash = await runScenario('function _draw() error("boom") end', { playtest: { goal: 'true' } });
  assert.equal(crash.playtest?.reason, 'crash');
  assert.equal(crash.playtest?.frame, 1);
  assert.equal(crash.frames, 0);
});

test('profiling reports sampled Lua work and draw counts across completed frames', async () => {
  const result = await runScenario(`function work()
  for i=1,25000 do sum = sum + i end
end
function _update() sum = 0 work() end
function _draw() for i=1,sys.frame() do gfx.clear(0) end end`, {}, 6, true);
  assert.equal(result.error, null);
  const stats = result.profile!;
  assert.equal(stats.frames, 6);
  assert.ok(stats.samples > 0);
  assert.ok(stats.hotspots.some(site => site.name === 'work' && site.line === 2));
  assert.equal(stats.slowest.length, 5);
  assert.ok(stats.slowest[0]!.totalMs >= stats.slowest[1]!.totalMs);
  assert.deepEqual(stats.drawCalls?.peak, { frame: 6, count: 6 });
  assert.equal(stats.drawCalls?.totals.clear, 21);
});
