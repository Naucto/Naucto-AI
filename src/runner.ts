import { fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { HeadlessRun, HeldAction, MultiplayerRun, NetworkConditions, PlayerScript } from '@naucto/engine/runtime';
import type { Observation, Scenario } from './scenario.js';
import type { Detail } from './tools/shared.js';

type HeadlessSummary = Pick<HeadlessRun, 'frames' | 'error' | 'console'> & {
  consoleOmitted: number;
  drawCounts: HeadlessRun['counts'];
  drawnCount: number;
};

type MultiplayerSummary = Pick<MultiplayerRun, 'frames' | 'events' | 'network'> & {
  players: Array<Omit<MultiplayerRun['players'][number], 'state'> & { consoleOmitted: number; stateCount: number }>;
  eventsOmitted: number;
  differences: Array<Pick<MultiplayerRun['differences'][number], 'path' | 'player'>>;
  divergenceCount: number;
};

const CHILD = fileURLToPath(new URL('./run-child.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MEMORY_MB = 384;
const AT_ONCE = 2;
let running = 0;

/** What a process holds in memory, buffers included, where the system says so. */
async function residentMb(pid: number): Promise<number> {
  try { return Number((await readFile(`/proc/${pid}/statm`, 'utf8')).split(' ')[1]) * 4096 / 1024 / 1024; } catch { return 0; }
}

export const runGame = <D extends Detail = 'normal'>(snapshot: string, { seconds, ...options }: {
  frames: number; held: HeldAction[]; draws: number; scenario?: Scenario; profile?: boolean; seconds?: number; detail?: D;
}) => runApart<(D extends 'summary' ? HeadlessSummary : HeadlessRun) & Partial<Observation>>({ snapshot, ...options }, seconds);

/** The same, on one console per player, all in that one process. */
export const runPlayers = <D extends Detail = 'normal'>(snapshot: string, { seconds, ...options }: {
  frames: number; players: PlayerScript[]; network?: NetworkConditions; seconds?: number; detail?: D;
}) => runApart<D extends 'summary' ? MultiplayerSummary : MultiplayerRun>({ snapshot, ...options }, seconds);

/**
 * Runs a save's game without a screen, apart from this service: the code comes from a project, so it
 * gets a process with no environment, no way to write a file or start another process, and a limit
 * on its time and memory. The engine's own limit on instructions stops an endless loop first.
 */
async function runApart<T>(message: { snapshot: string } & Record<string, unknown>, seconds = 15): Promise<T> {
  return withRunSlot(async () => {
    const worker = gameWorker();
    try { return await worker.send<T>(message, seconds); } finally { worker.close(); }
  });
}

/** One isolated VM process. A debugger may keep it alive between bounded steps. */
export function gameWorker() {
  const child = fork(CHILD, [], {
    execArgv: ['--permission', `--allow-fs-read=${ROOT}node_modules/*`, `--allow-fs-read=${ROOT}src/*`, `--allow-fs-read=${ROOT}package.json`, '--max-old-space-size=192', '--no-warnings'],
    env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], cwd: ROOT,
  });
  let pending: { fail: (error: Error) => void; accept: (result: unknown) => void } | undefined;
  const close = () => {
    if (!child.killed) child.kill('SIGKILL');
    clearInterval(watch);
  };
  const failed = (error: Error) => { close(); pending?.fail(error); };
  const watch = setInterval(() => {
    if (pending && child.pid) void residentMb(child.pid).then(mb => {
      if (mb > MEMORY_MB) failed(new Error(`The game used more than ${MEMORY_MB} MB of memory and was stopped`));
    });
  }, 25);
  child.on('message', answer => pending?.accept(answer));
  child.on('error', failed);
  child.once('exit', code => failed(new Error(`The game could not be run (exit ${code ?? 'killed'}): it may have run out of memory`)));
  async function send<T>(message: object, seconds = 15): Promise<T> {
    if (!child.connected || child.killed) throw new Error('The game process ended');
    if (pending) throw new Error('The game is already advancing');
    const timer = setTimeout(() => failed(new Error('The game took too long to run and was stopped')), seconds * 1000);
    try {
      return await new Promise<T>((resolve, reject) => {
        pending = { fail: reject, accept: value => resolve(value as T) };
        child.send(message);
      });
    } finally { clearTimeout(timer); pending = undefined; }
  }
  return { send, close };
}

/** Queue individual cases so long jobs yield to previews, debugging and other projects. */
const waiting: (() => void)[] = [];
export async function withRunSlot<T>(use: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (running >= AT_ONCE) {
    if (waiting.length >= 8) throw new Error('The game queue is full. Try again in a few seconds.');
    const deadline = signal ?? AbortSignal.timeout(16_000);
    await new Promise<void>((resolve, reject) => {
      const enter = () => { deadline.removeEventListener('abort', abort); resolve(); };
      const abort = () => {
        waiting.splice(waiting.indexOf(enter), 1);
        reject(signal?.reason ?? new Error('Timed out waiting for a game slot'));
      };
      deadline.addEventListener('abort', abort, { once: true });
      waiting.push(enter);
    });
  } else running++;
  try {
    signal?.throwIfAborted();
    return await use();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}
