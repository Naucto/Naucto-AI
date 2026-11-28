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
const { runHeadless } = await import('@naucto/engine/runtime');

const short = value => typeof value === 'string' && value.length > 300 ? `${value.slice(0, 300)}…` : value;

process.once('message', ({ snapshot, frames, held, draws }) => {
  const open = openState(snapshot);
  const run = runHeadless(open.game, { frames, held });
  const answer = {
    ...run,
    error: run.error && { ...run.error, message: short(run.error.message), traceback: short(run.error.traceback) },
    console: run.console.slice(-100).map(line => ({ ...line, text: short(line.text) })),
    drawn: run.drawn.slice(0, draws).map(call => ({ op: call.op, args: call.args.map(short) })),
    omitted: run.omitted + Math.max(0, run.drawn.length - draws),
  };
  process.send(answer, () => process.exit(0));
});
