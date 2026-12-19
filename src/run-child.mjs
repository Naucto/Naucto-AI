// Runs one game for the MCP, in a process of its own: the game's Lua is not trusted. Started with
// no environment, no file system beyond the engine and a small heap, and killed by its parent when
// it takes too long or too much memory.
import './probe.js';
import { createRequire } from 'node:module';

// The Lua machine loads a terminal prompt for its `debug.debug`, which reaches for the host's
// internals as it loads. Nobody is at a terminal here: it gets nothing instead.
const require = createRequire(import.meta.url);
const prompt = createRequire(require.resolve('fengari')).resolve('readline-sync');
require.cache[prompt] = { id: prompt, filename: prompt, loaded: true, exports: { setDefaultOptions() {}, prompt: () => 'cont' } };

const { openState } = await import('@naucto/engine/headless');
const { runHeadless, runMultiplayer, startHeadless, STEP_MS } = await import('@naucto/engine/runtime');

const short = value => typeof value === 'string' && value.length > 300 ? `${value.slice(0, 300)}…` : value;

const shortError = error => error && { ...error, message: short(error.message), traceback: short(error.traceback) };
const shortLines = (lines, kept) => lines.slice(-kept).map(line => ({ ...line, text: short(line.text) }));
const summaryLog = ({ error, console }) => ({
  error: shortError(error), console: shortLines(console, 5), consoleOmitted: Math.max(0, console.length - 5),
});
const reply = answer => process.send(answer, () => process.exit(0));
/** What fits in an answer of a shared table, and how much of it did not. */
const PATHS = 200;
const shortState = state => {
  if (!state) return { state };
  const entries = Object.entries(state);
  return { state: Object.fromEntries(entries.slice(0, PATHS).map(([path, value]) => [path, shortValue(value)])), ...(entries.length > PATHS ? { pathsLeftOut: entries.length - PATHS } : {}) };
};
const shortValue = value => {
  if (typeof value !== 'object' || value === null) return short(value);
  const written = JSON.stringify(value);
  return written.length > 300 ? short(written) : value;
};

// Keep the same VM and input source for a debugger. Each command's holds are relative
// to that step, and actions from the previous command must receive a release edge.
function interactive(game, first) {
  let frame = 0;
  const controls = [];
  const probe = globalThis.createProbe(first.scenario, first.profile);
  const { engine, gfx, read } = startHeadless(game, controls, () => frame, undefined, probe.inspection);
  function step({ held = [], frames, replay }) {
    probe.resume();
    const heldBefore = controls.filter(each => each.to > 0);
    controls.length = 0;
    for (const previous of heldBefore) controls.push({ ...previous, from: 0, to: 0 });
    controls.push(...held, ...probe.generated);
    for (frame = 1; frame <= frames && !engine.error; frame++) {
      probe.input(frame);
      engine.tick(STEP_MS);
      if (!engine.error) probe.draws?.(engine.stats.frame, gfx.counts);
      if (!replay && probe.stopped) break;
    }
    return { ...read(), ...probe.report(engine.error, engine.stats.frame), drawn: gfx.calls, omitted: gfx.omitted, counts: Object.fromEntries(gfx.counts) };
  }
  if (!first.debug) {
    try { return step(first); } finally { engine.destroy(); }
  }
  const advance = command => {
    const { drawn, omitted, counts, ...run } = step(command);
    process.send({ ...run, error: shortError(run.error), console: shortLines(run.console, 100), drawCounts: counts });
    engine.console.clear();
  };
  process.once('disconnect', () => process.exit(0));
  process.on('message', advance);
  advance(first);
}

// Keep only the original bytes between cases. Each run gets a new document and Lua VM.
function batchWorker(snapshot, first) {
  const advance = command => {
    const open = openState(snapshot);
    try {
      const { frames, metrics, stoppedAt, playtest, error } = interactive(open.game, command);
      process.send({ frames, metrics, stoppedAt, playtest, error: shortError(error) });
    } catch (error) {
      process.send({ frames: 0, error: { message: short(String(error)) }, console: [] });
    } finally { open.close(); }
  };
  process.once('disconnect', () => process.exit(0));
  process.on('message', advance);
  advance(first);
}

process.once('message', async command => {
  const { snapshot, frames, held, draws, players, network, detail = 'normal' } = command;
  if (command.batch) { batchWorker(snapshot, command); return; }
  const open = openState(snapshot);
  if (command.debug) { interactive(open.game, command); return; }
  if (players) {
    const run = await runMultiplayer(open.game, { frames, players, network });
    if (detail === 'summary') {
      reply({
        frames: run.frames,
        ...(run.network && { network: run.network }),
        players: run.players.map(({ state, ...player }) => ({
          ...player, ...summaryLog(player), stateCount: state ? Object.keys(state).length : 0,
        })),
        events: run.events.slice(-5),
        eventsOmitted: Math.max(0, run.events.length - 5),
        differences: run.differences.slice(0, 5).map(({ path, player }) => ({ path: short(path), player })),
        divergenceCount: run.differences.length,
      });
      return;
    }
    reply({
      ...run,
      players: run.players.map(({ state, ...player }) => ({ ...player, error: shortError(player.error), console: shortLines(player.console, 50), ...shortState(state) })),
      events: run.events.slice(0, 200),
      differences: run.differences.slice(0, 100).map(each => ({ ...each, host: shortValue(each.host), held: shortValue(each.held) })),
      ...(run.differences.length > 100 ? { differencesLeftOut: run.differences.length - 100 } : {}),
    });
    return;
  }
  const run = command.scenario || command.profile ? interactive(open.game, command) : runHeadless(open.game, { frames, held });
  if (detail === 'summary') {
    reply({
      frames: run.frames, metrics: run.metrics, stoppedAt: run.stoppedAt, playtest: run.playtest, profile: run.profile,
      ...summaryLog(run),
      drawCounts: run.counts,
      drawnCount: Object.values(run.counts).reduce((sum, count) => sum + count, 0),
    });
    return;
  }
  reply({
    ...run,
    error: shortError(run.error),
    console: shortLines(run.console, 100),
    drawn: run.drawn.slice(0, draws).map(call => ({ op: call.op, args: call.args.map(short) })),
    omitted: run.omitted + Math.max(0, run.drawn.length - draws),
  });
});
