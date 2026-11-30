// Runs one game for the MCP, in a process of its own: the game's Lua is not trusted. Started with
// no environment, no file system beyond the engine and a small heap, and killed by its parent when
// it takes too long or too much memory.
import { createRequire } from 'node:module';

// The Lua machine loads a terminal prompt for its `debug.debug`, which reaches for the host's
// internals as it loads. Nobody is at a terminal here: it gets nothing instead.
const require = createRequire(import.meta.url);
const prompt = createRequire(require.resolve('fengari')).resolve('readline-sync');
require.cache[prompt] = { id: prompt, filename: prompt, loaded: true, exports: { setDefaultOptions() {}, prompt: () => 'cont' } };

const { openState } = await import('@naucto/engine/headless');
const { runHeadless, runMultiplayer } = await import('@naucto/engine/runtime');

const short = value => typeof value === 'string' && value.length > 300 ? `${value.slice(0, 300)}…` : value;

const shortError = error => error && { ...error, message: short(error.message), traceback: short(error.traceback) };
const shortLines = (lines, kept) => lines.slice(-kept).map(line => ({ ...line, text: short(line.text) }));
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

process.once('message', async ({ snapshot, frames, held, draws, players }) => {
  const open = openState(snapshot);
  if (players) {
    const run = await runMultiplayer(open.game, { frames, players });
    reply({
      ...run,
      players: run.players.map(({ state, ...player }) => ({ ...player, error: shortError(player.error), console: shortLines(player.console, 50), ...shortState(state) })),
      events: run.events.slice(0, 200),
      differences: run.differences.slice(0, 100).map(each => ({ ...each, host: shortValue(each.host), held: shortValue(each.held) })),
      ...(run.differences.length > 100 ? { differencesLeftOut: run.differences.length - 100 } : {}),
    });
    return;
  }
  const run = runHeadless(open.game, { frames, held });
  reply({
    ...run,
    error: shortError(run.error),
    console: shortLines(run.console, 100),
    drawn: run.drawn.slice(0, draws).map(call => ({ op: call.op, args: call.args.map(short) })),
    omitted: run.omitted + Math.max(0, run.drawn.length - draws),
  });
});
