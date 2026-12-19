import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runGame, runPlayers } from '../src/runner.js';
import { templates } from '../src/templates.js';
import { state } from './project.js';

const run = (source: string, options: { frames?: number; seconds?: number } = {}) =>
  runGame(state(game => game.setFileText(game.files[0]!.id, source)), { frames: options.frames ?? 2, held: [], draws: 10, seconds: options.seconds });

test('an error comes back with its file and line', async () => {
  const { error, frames } = await run('function _update()\n  local t = nil\n  t.x = 1\nend');
  assert.deepEqual([error?.phase, error?.file, error?.line, frames], ['update', 'main', 3, 0]);
});

test('the process a game runs in has no environment and no file to reach', async () => {
  const { console: lines } = await run('print(tostring(os.getenv), tostring(os.execute), tostring(io and io.open), tostring(dofile), tostring(loadfile), tostring(require and package))');
  assert.equal(lines[0]?.text.replace(/\s+/g, ' ').trim(), 'nil nil nil nil nil nil');
});

test('a loop that never ends is stopped by the engine', async () => {
  assert.equal((await run('while true do end')).error?.kind, 'budget');
});

test('a game that takes too long is stopped, and the next one runs', async () => {
  await assert.rejects(run('function _update() for i = 1, 900000 do local a = i * 2 end end', { frames: 3600, seconds: 1 }), /too long/);
  assert.equal((await run('print(1)')).error, null);
});

test('a game that takes too much memory is stopped, and the service is not', async () => {
  const hungry = 'local t = {}\nfunction _update() for i = 1, 40 do t[#t + 1] = string.rep("x" .. #t, 4000000) end end';
  let outcome = '';
  try { outcome = (await run(hungry, { frames: 600 })).error?.message ?? 'ran'; } catch (error) { outcome = (error as Error).message; }
  assert.match(outcome, /memory|too long|run/i);
  assert.equal((await run('print(1)')).error, null);
});

test('summary counts omitted prints before clipping and bounds even very long lines', async () => {
  const snapshot = state(game => game.setFileText(game.files[0]!.id,
    'function _update() print(string.rep("x", 400)) end\nfunction _draw() gfx.clear(1) end'));
  const single = await runGame(snapshot, { frames: 140, draws: 0, held: [], detail: 'summary' });
  assert.equal(single.drawnCount, 1);
  const multi = await runPlayers(snapshot, { frames: 140, players: [{ held: [] }, { held: [] }], detail: 'summary' });
  for (const log of [single, ...multi.players]) {
    assert.equal(log.console.length, 5);
    assert.equal(log.consoleOmitted, 135);
    assert.ok(log.console.every(line => line.text.length <= 301));
  }
});

test('several players meet in one process, and what each has of the session comes back', async () => {
  const source = `local on = false
function start() on = true end
function _update()
  if not on and input.held("left") then net.host({ max_players = 2 }, start) end
  if not on and input.held("right") then net.join(start) end
  if on and input.held("up") then net.state["p" .. net.id()] = string.rep("x", 400) end
end`;
  const at = (action: string, frame: number) => ({ action, from: frame, to: frame });
  const run = await runPlayers(state(game => game.setFileText(game.files[0]!.id, source)), {
    frames: 30, players: [{ held: [at('left', 2), at('up', 10)] }, { held: [at('right', 4), at('up', 12)], leave: 25 }],
  });
  assert.deepEqual(run.players.map(player => [player.error, player.role, player.id, Object.keys(player.state ?? {}).sort()]), [[null, 'host', 1, ['p1', 'p2']], [null, 'slave', 2, ['p1', 'p2']]]);
  assert.equal(String(run.players[0]!.state!.p1).length, 301);
  assert.deepEqual(run.events.map(({ frame, player, what }) => [frame, player, what]), [[2, 1, 'hosts'], [4, 2, 'joins'], [25, 2, 'leaves']]);
  assert.deepEqual(run.differences, []);
});

test('gfx.sheet is the engine\'s, and its reference is here to be read', async () => {
  const { DOCS } = await import('@naucto/engine/docs');
  assert.ok(DOCS.entries.some(entry => entry.name === 'gfx.sheet' || entry.name === 'sheet'));
  const { console: lines, error } = await runGame(state(game => {
    game.addSheet('foe', 64, 64);
    game.setFileText(game.files[0]!.id, 'print(gfx.sheet("foe"))');
  }), { frames: 1, held: [], draws: 0 });
  assert.deepEqual([error, lines[0]?.text], [null, '256']);
});

test('the timing template keeps time to the frame: timers, waits, tweens, input in a task and hitstop', async () => {
  const game = `${templates.timing}
local box, log, frozen = { x = 0, y = 0 }, {}, 0
local function at(what) log[#log + 1] = what .. "@" .. math.floor(motion.time * 60 + 0.5) end
function _init()
  motion.after(0.5, function() at("after") end)
  local n, tick = 0, nil
  tick = motion.every(0.25, function() n = n + 1; at("every" .. n); if n == 2 then motion.cancel(tick) end end)
  motion.tween(box, "x", 100, 1, "back", "out", function() at("replaced tween ended") end)
  motion.after(0.1, function() motion.tween(box, "x", 50, 0.5, "quad", "in_out") end)
  motion.go(function()
    motion.wait(0.2) at("waited")
    motion.wait_until(function() return input.pressed("a") end) at("pressed")
    motion.hitstop(0.1) motion.shake(3, 0.2)
    motion.wait_tween(motion.tween(box, "y", 10, 0.1, "bounce", "out")) at("y=" .. box.y)
  end)
  at("missing=" .. tostring(not pcall(motion.tween, box, "missing", 1, 1)))
end
function _update() if not motion.update() then frozen = frozen + 1 end end
function _draw() if sys.frame() == 119 then print(table.concat(log, " ") .. " x=" .. box.x .. " frozen=" .. frozen) end end`;
  const result = await runGame(state(edit => edit.setFileText(edit.files[0]!.id, game)), { frames: 120, held: [{ action: 'a', from: 60, to: 61 }], draws: 0 });
  assert.equal(result.error, null);
  assert.equal(result.console.at(-1)?.text, 'missing=true@0 waited@13 every1@15 after@30 every2@30 pressed@60 y=10@66 x=50.0 frozen=6');
});
