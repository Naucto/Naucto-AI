import { fork } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { HeadlessRun, HeldAction, MultiplayerRun, PlayerScript } from '@naucto/engine/runtime';

const CHILD = fileURLToPath(new URL('./run-child.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MEMORY_MB = 384;
const AT_ONCE = 2;
let running = 0;

/** What a process holds in memory, buffers included, where the system says so. */
async function residentMb(pid: number): Promise<number> {
  try { return Number((await readFile(`/proc/${pid}/statm`, 'utf8')).split(' ')[1]) * 4096 / 1024 / 1024; } catch { return 0; }
}

export const runGame = (snapshot: string, { seconds, ...options }: { frames: number; held: HeldAction[]; draws: number; seconds?: number }): Promise<HeadlessRun> =>
  runApart<HeadlessRun>({ snapshot, ...options }, seconds);

/** The same, on one console per player, all in that one process. */
export const runPlayers = (snapshot: string, { seconds, ...options }: { frames: number; players: PlayerScript[]; seconds?: number }): Promise<MultiplayerRun> =>
  runApart<MultiplayerRun>({ snapshot, ...options }, seconds);

/**
 * Runs a save's game without a screen, apart from this service: the code comes from a project, so it
 * gets a process with no environment, no way to write a file or start another process, and a limit
 * on its time and memory. The engine's own limit on instructions stops an endless loop first.
 */
async function runApart<T>(message: { snapshot: string } & Record<string, unknown>, seconds = 15): Promise<T> {
  if (running >= AT_ONCE) throw new Error('Other games are running; try again in a few seconds');
  running += 1;
  try {
    return await new Promise((resolve, reject) => {
      const child = fork(CHILD, [], {
        execArgv: ['--permission', `--allow-fs-read=${ROOT}node_modules/*`, `--allow-fs-read=${ROOT}src/*`, `--allow-fs-read=${ROOT}package.json`, '--max-old-space-size=192', '--no-warnings'],
        env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], cwd: ROOT,
      });
      let done = false;
      const finish = (settle: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer); clearInterval(watch);
        child.kill('SIGKILL');
        settle();
      };
      const timer = setTimeout(() => finish(() => reject(new Error('The game took too long to run and was stopped'))), seconds * 1000);
      const watch = setInterval(() => {
        if (child.pid) void residentMb(child.pid).then(mb => { if (mb > MEMORY_MB) finish(() => reject(new Error(`The game used more than ${MEMORY_MB} MB of memory and was stopped`))); });
      }, 25);
      child.once('message', answer => finish(() => resolve(answer as T)));
      child.once('error', error => finish(() => reject(error)));
      child.once('exit', code => finish(() => reject(new Error(`The game could not be run (exit ${code ?? 'killed'}): it may have run out of memory`))));
      child.send(message);
    });
  } finally { running -= 1; }
}
