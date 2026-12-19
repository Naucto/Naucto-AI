import type { HeadlessRun } from '@naucto/engine/runtime';
import { gameWorker, withRunSlot } from './runner.js';
import { type Observation, type Scenario, type ScenarioMetric } from './scenario.js';

type Params = Record<string, number | boolean>;
type Metrics = Record<string, ScenarioMetric>;
export interface SimulationCase extends Pick<Scenario, 'seed' | 'setup'> { label?: string; parameters?: Params; index?: number }
export interface SimulationRequest extends Pick<Scenario, 'setup' | 'watch' | 'stopWhen' | 'playtest'> {
  cases: SimulationCase[]; frames: number; seconds?: number;
  groupBy?: string[]; outcome?: string; skipDraw?: boolean;
}
type Run = Observation & Pick<HeadlessRun, 'frames' | 'error'>;
type Identity = { index: number; seed: number; label?: string; parameters?: Params };
type Row = Identity & { frames: number; stoppedAt: number | null; metrics: Metrics };
type Failure = Identity & { frames?: number; playtest?: Observation['playtest']; error: NonNullable<Run['error']> | { message: string } };
type Group = { parameters: Params; completed: number; aggregate: Metrics; outcomes: Map<unknown, number> };
export const MAX_CASES = 4096;

export function parameterCombinations(parameters: Record<string, (number | boolean)[]>, limit = 32): SimulationCase[] {
  const entries = Object.entries(parameters);
  if (!entries.length || entries.length > 16) throw new Error('Give 1 to 16 parameters');
  let cases: SimulationCase[] = [{}];
  for (const [name, values] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(name)) throw new Error('Invalid parameter name');
    if (cases.length * values.length > limit) throw new Error(`Parameter combinations exceed the ${limit}-case limit`);
    cases = cases.flatMap(item => values.map(value => ({ parameters: { ...item.parameters, [name]: value } })));
  }
  return cases;
}

function merge(total: Metrics, metrics: Metrics) {
  for (const [name, metric] of Object.entries(metrics)) {
    const previous = total[name];
    if (!previous) { total[name] = { ...metric }; continue; }
    const left = previous.mean === undefined ? 0 : previous.numericSamples ?? previous.samples;
    const right = metric.mean === undefined ? 0 : metric.numericSamples ?? metric.samples;
    previous.samples += metric.samples;
    if (left + right) {
      previous.mean = ((previous.mean ?? 0) * left + (metric.mean ?? 0) * right) / (left + right);
      previous.min = Math.min(previous.min ?? Infinity, metric.min ?? Infinity);
      previous.max = Math.max(previous.max ?? -Infinity, metric.max ?? -Infinity);
      if (left + right < previous.samples) previous.numericSamples = left + right;
    }
    previous.last = metric.last;
  }
}

/** Merge in case order, even when two workers finish out of order. An outcome votes once per game. */
function summarize(results: Row[], request: SimulationRequest) {
  const aggregate: Metrics = Object.create(null);
  const groups = new Map<string, Group>();
  for (const row of results) {
    merge(aggregate, row.metrics);
    if (!request.groupBy?.length && !request.outcome) continue;
    const parameters = Object.fromEntries((request.groupBy ?? []).map(name => [name, row.parameters![name]!]));
    const key = JSON.stringify(parameters);
    let group = groups.get(key);
    if (!group) {
      group = { parameters, completed: 0, aggregate: Object.create(null), outcomes: new Map() };
      groups.set(key, group);
    }
    group.completed++;
    merge(group.aggregate, row.metrics);
    if (request.outcome) {
      const outcome = row.metrics[request.outcome]?.last ?? null;
      group.outcomes.set(outcome, (group.outcomes.get(outcome) ?? 0) + 1);
    }
  }
  return { aggregate, groups: [...groups.values()].map(({ outcomes, ...group }) => ({
    ...group, outcomes: [...outcomes].map(([value, count]) => ({ value, count, percent: Math.round(count * 10000 / group.completed) / 100 })),
  })) };
}

export interface BatchProgress { finished: number; failed: number }
export async function simulateBatch(snapshot: string, request: SimulationRequest, background?: {
  control: AbortController; progress: BatchProgress;
}) {
  const { cases, frames, outcome } = request;
  const watches = [...new Set([...(request.watch ?? []), ...(outcome ? [outcome] : [])])];
  const control = background?.control ?? new AbortController();
  const { signal } = control;
  const deadline = Date.now() + (background ? 3600_000 : 40_000);
  const budget = background ? 32_000_000 : 60_000;
  const timer = setTimeout(() => control.abort(new Error('Batch time limit')), deadline - Date.now());
  const rows: Row[] = [], failures: Failure[] = [], skipped: (Identity & { reason: string })[] = [];
  let cursor = 0;
  async function lane() {
    let worker: ReturnType<typeof gameWorker> | undefined;
    const close = () => { worker?.close(); worker = undefined; };
    signal.addEventListener('abort', close, { once: true });
    try {
      while (cursor < cases.length) {
        const index = cursor++, item = cases[index]!;
        const { seed = 1, label, parameters } = item;
        const identity = { index: item.index ?? index, seed, label, parameters };
        if (signal.aborted || (index + 1) * frames > budget) {
          skipped.push({ ...identity, reason: signal.aborted ? signal.reason.message : 'Batch frame limit' });
          continue;
        }
        try {
          const vars = Object.entries(parameters ?? {}).map(([k, v]) => `_G["${k}"] = ${v}`);
          const setup = [...vars, request.setup, item.setup, request.skipDraw && '_draw = nil _scanline = nil'].filter(Boolean).join('\n');
          const scenario = { setup, seed, watch: watches, stopWhen: request.stopWhen, playtest: request.playtest };
          const run = await withRunSlot(async () => {
            const first = !worker;
            worker ??= gameWorker();
            return worker.send<Run>({
              batch: true, snapshot: first ? snapshot : undefined, frames, scenario,
            }, Math.min(request.seconds ?? 10, Math.max(0.01, (deadline - Date.now()) / 1000)));
          }, signal);
          if (run.error || run.playtest?.status === 'failed') {
            const message = run.playtest?.assertion ?? run.playtest?.reason ?? 'Playtest failed';
            failures.push({ ...identity, frames: run.frames, playtest: run.playtest, error: run.error ?? { message } });
          }
          else if (watches.some(name => !run.metrics[name])) failures.push({ ...identity, frames: run.frames, error: { message: 'A watch did not report. Check the watch expression.' } });
          else rows.push({ ...identity, frames: run.frames, stoppedAt: run.stoppedAt, metrics: run.metrics });
        } catch (error) {
          close();
          if (signal.aborted) skipped.push({ ...identity, reason: signal.reason.message });
          else failures.push({ ...identity, error: { message: error instanceof Error ? error.message : String(error) } });
        }
        if (background) {
          background.progress.finished = rows.length + failures.length;
          background.progress.failed = failures.length;
        }
      }
    } finally { signal.removeEventListener('abort', close); close(); }
  }
  try {
    await Promise.all(Array.from({ length: background ? 2 : 1 }, lane));
    const order = (a: Identity, b: Identity) => a.index - b.index;
    const results = rows.sort(order);
    return { ...summarize(results, request), results, failures: failures.sort(order), failureCount: failures.length,
      total: cases.length, completed: results.length, skipped: skipped.sort(order) };
  } finally { clearTimeout(timer); }
}
