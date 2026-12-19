import { randomBytes } from 'node:crypto';
import type { HeadlessRun, HeldAction } from '@naucto/engine/runtime';
import { captureGame, captureSchema, contactSheet, type Capture } from './capture.js';
import { gameWorker, withRunSlot } from './runner.js';
import { type Observation, type Scenario, type ScenarioMetric } from './scenario.js';
import type { ProjectSession } from './session.js';

const IDLE_MS = 60_000;
const LIMIT = 3600;
type Step = Observation & Pick<HeadlessRun, 'frames' | 'error' | 'console'> & { drawCounts: HeadlessRun['counts'] };
type Debugger = {
  scope: string; revision: number; frames: number; busy: boolean;
  worker: ReturnType<typeof gameWorker>;
  scenario: Scenario; inputs: HeldAction[];
  metrics: Record<string, ScenarioMetric>;
  checkpoints: Map<string, { frame: number; metrics: Record<string, ScenarioMetric> }>;
  expiry?: NodeJS.Timeout;
};
const sessions = new Map<string, Debugger>();
const checkpointFrames = (debug: Debugger) => Object.fromEntries([...debug.checkpoints].map(([key, point]) => [key, point.frame]));
function replayCheck(expected: Debugger['metrics'] | undefined, actual: Debugger['metrics']) {
  if (!expected) return;
  const shared = Object.keys(expected).filter(key => Object.hasOwn(actual, key));
  const differences = shared.filter(key => JSON.stringify(expected[key]) !== JSON.stringify(actual[key]));
  return { compared: shared.length, differences };
}

function close(id: string, current: Debugger) {
  clearTimeout(current.expiry);
  current.worker.close();
  sessions.delete(id);
}

export function closeDebugSessions() {
  for (const [id, session] of sessions) close(id, session);
}

export const debugActions = ['start', 'step', 'checkpoint', 'rewind', 'watch', 'capture', 'stop'] as const;
interface Command extends Scenario {
  action: typeof debugActions[number]; sessionId?: string; frames: number; held: HeldAction[];
  checkpoint?: string; capture?: Capture;
}

const through = (holds: HeldAction[], end: number) => holds.filter(hold => hold.from <= end)
  .map(hold => ({ ...hold, to: Math.min(hold.to, end) }));

/** Checkpoints name frames on the current input timeline. Only a successful replay replaces a VM. */
export async function debugGame(session: ProjectSession, command: Command) {
  const { action, frames, held, checkpoint, capture, sessionId: id, ...scenario } = command;
  if (action === 'start' && id !== undefined) throw new Error('Start without a sessionId');
  if (action !== 'start' && (scenario.seed !== undefined || scenario.setup !== undefined || scenario.stopWhen !== undefined))
    throw new Error('Choose seed, setup and stopWhen at debug start');
  if (action !== 'start' && action !== 'watch' && scenario.watch) throw new Error('Change expressions with action=watch');
  if (action === 'watch' && !scenario.watch) throw new Error('Supply watch expressions, or [] to clear');
  if (held.length && action !== 'start' && action !== 'step') throw new Error('Hold buttons on start or step');
  if (held.some(h => h.from > h.to || h.to > frames)) throw new Error('Holds must be within the debug step');
  if (capture && action !== 'capture') throw new Error('Select frames with action=capture');
  if (checkpoint && action !== 'checkpoint' && action !== 'rewind') throw new Error('Use a checkpoint name with checkpoint or rewind');
  const sessionId = id ?? randomBytes(12).toString('base64url');
  let active = sessions.get(sessionId);
  if (action !== 'start' && (!active || active.scope !== session.scope))
    throw new Error('Debug session unavailable. Start a new one.');
  if (active?.busy) throw new Error('This session is already advancing');
  if (action === 'stop' && active) {
    close(sessionId, active);
    return { report: { stopped: true } };
  }
  if (active) { active.busy = true; clearTimeout(active.expiry); }
  try {
    const save = await session.read('draft', (game, draft) => {
      for (const { action } of held) if (!game.actions.some(control => control.name === action))
        throw new Error('No control named ' + action);
      return draft;
    });
    if (active && save.revision !== active.revision) {
      close(sessionId, active);
      throw new Error('Draft changed. Start a new session.');
    }
    const meta = { sessionId, revision: save.revision };
    if (active && action === 'checkpoint') {
      if (!checkpoint) throw new Error('Name this checkpoint');
      if (active.checkpoints.size >= 16 && !active.checkpoints.has(checkpoint)) throw new Error('Limit of 16 checkpoints');
      active.checkpoints.set(checkpoint, { frame: active.frames, metrics: active.metrics });
      return { report: { ...meta, frames: active.frames, checkpoints: checkpointFrames(active) } };
    }
    if (active && action === 'capture') {
      const selected = capture ?? captureSchema.parse({ frames: [active.frames] });
      const { shots, console, ...replay } = await captureGame(save.snapshot, {
        frames: active.frames, held: active.inputs, capture: selected, replay: true, scenario: active.scenario,
      });
      return { picture: shots.length ? contactSheet(shots, selected) : undefined,
        report: { ...meta, ...replay, replayed: true, replayCheck: replayCheck(active.metrics, replay.metrics ?? {}), captured: shots.map(shot => shot.frame) } };
    }
    if (active && action === 'step') {
      const previous = active.frames;
      if (previous + frames > LIMIT) throw new Error('Debug session exceeds 3600 frames. Rewind or start a new one.');
      if (active.inputs.length + held.length > 1024) throw new Error('Debug timeline exceeds 1024 holds');
      const current = active;
      const result = await withRunSlot(async () => {
        try { return await current.worker.send<Step>({ frames, held }); }
        catch (error) { close(sessionId, current); throw error; }
      });
      active.inputs.push(...through(held, result.frames - previous).map(h => ({ ...h, from: h.from + previous, to: h.to + previous })));
      active.frames = result.frames;
      active.metrics = result.metrics;
      const stopped = !!result.error || result.frames >= LIMIT;
      if (stopped) close(sessionId, active);
      return { report: { ...meta, ...result, console: result.console.slice(-5), stopped } };
    }
    if (!active && (sessions.size >= 2 || [...sessions.values()].some(entry => entry.scope === session.scope)))
      throw new Error('Debug limit reached. Stop an existing session or wait for expiry.');
    const saved = checkpoint ? active?.checkpoints.get(checkpoint) : undefined;
    const target = active && action === 'rewind'
      ? (checkpoint ? saved?.frame : active.frames - frames) : active?.frames ?? frames;
    if (!target || target < 1) throw new Error('Unknown checkpoint or rewind before frame 1');
    const config = active ? { ...active.scenario, ...(action === 'watch' && { watch: scenario.watch }) } : { ...scenario, seed: scenario.seed ?? 1 };
    const inputs = active ? through(active.inputs, target) : held;
    const candidate: Debugger = {
      scope: session.scope, revision: save.revision, worker: gameWorker(), frames: 0, busy: true,
      scenario: config, inputs, metrics: {}, checkpoints: new Map(active?.checkpoints),
    };
    if (!active) sessions.set(sessionId, candidate);
    try {
      const result = await withRunSlot(() => candidate.worker.send<Step>({
        debug: true, snapshot: save.snapshot, frames: target, held: inputs, scenario: config, replay: !!active,
      }));
      const stopped = !!result.error;
      const check = replayCheck(saved?.metrics ?? (action === 'watch' ? active?.metrics : undefined), result.metrics);
      const report = { ...meta, ...result, replayed: !!active, replayCheck: check, seed: config.seed, console: result.console.slice(-5), stopped };
      if (stopped || check?.differences.length) return { report: { ...report, sessionPreserved: !!active } };
      if (active) active.worker.close();
      candidate.frames = result.frames;
      candidate.metrics = result.metrics;
      candidate.inputs = through(inputs, result.frames);
      for (const [name, point] of candidate.checkpoints) if (point.frame > result.frames) candidate.checkpoints.delete(name);
      active = candidate;
      sessions.set(sessionId, active);
      return { report: { ...report, checkpoints: checkpointFrames(active) } };
    } finally {
      if (active !== candidate) {
        candidate.worker.close();
        if (!active) sessions.delete(sessionId);
      }
    }
  } finally {
    if (active && sessions.get(sessionId) === active) {
      const current = active;
      current.busy = false;
      current.expiry = setTimeout(() => close(sessionId, current), IDLE_MS);
    }
  }
}
