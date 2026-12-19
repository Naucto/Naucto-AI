import { randomBytes } from 'node:crypto';
import { previewLink } from './media.js';
import { simulateBatch, type BatchProgress, type SimulationRequest } from './simulation.js';

type Report = Awaited<ReturnType<typeof simulateBatch>>;
interface Job {
  scope: string; revision: number; total: number; progress: BatchProgress;
  status: 'running' | 'complete' | 'cancelled' | 'timedOut' | 'failed';
  controller: AbortController;
  summary?: ReturnType<typeof compactReport>;
  link?: ReturnType<typeof previewLink>;
  error?: string;
}
const jobs = new Map<string, Job>();

export function compactReport({ results, failures, skipped, groups, ...counts }: Report) {
  return { ...counts, failures: failures.slice(0, 5), skipped: skipped.slice(0, 5), skippedCount: skipped.length,
    groups: groups.slice(0, 12).map(group => ({ ...group, outcomes: group.outcomes.slice(0, 12), outcomeCount: group.outcomes.length })),
    groupCount: groups.length };
}

export function startBatch(scope: string, revision: number, snapshot: string, request: SimulationRequest) {
  const active = [...jobs.values()].filter(job => job.status === 'running');
  if (active.some(job => job.scope === scope) || active.length >= 2)
    throw new Error('Background simulation limit reached. Finish or cancel a running batch first.');
  if (jobs.size >= 24) {
    for (const [id, job] of jobs) if (job.status !== 'running') { jobs.delete(id); break; }
  }
  const id = randomBytes(12).toString('base64url');
  const job: Job = {
    scope, revision, total: request.cases.length, status: 'running',
    controller: new AbortController(), progress: { finished: 0, failed: 0 },
  };
  jobs.set(id, job);
  // Retain no HTTP request, Backend token or ProjectSession in a background job.
  void simulateBatch(snapshot, request, { control: job.controller, progress: job.progress }).then(report => {
    if (job.status === 'cancelled') return;
    job.summary = compactReport(report);
    job.link = previewLink({ scope }, revision, 'json', Buffer.from(JSON.stringify(report)));
    job.status = job.controller.signal.aborted ? 'timedOut' : 'complete';
  }).catch(error => {
    job.status = 'failed';
    job.error = error instanceof Error ? error.message : String(error);
  }).finally(() => {
    setTimeout(() => jobs.delete(id), 600_000).unref();
  });
  return readBatch(scope, revision, id);
}

export function cancelBatches() {
  for (const job of jobs.values()) {
    if (job.status === 'running') cancel(job);
  }
}

function cancel(job: Job) {
  job.status = 'cancelled';
  job.controller.abort(new Error('Batch cancelled'));
}

export function readBatch(scope: string, revision: number, jobId: string, requestedCancel = false) {
  const job = jobs.get(jobId);
  if (!job || job.scope !== scope) throw new Error('Simulation job unavailable or expired');
  const stale = job.revision !== revision;
  if (job.status === 'running' && (requestedCancel || stale)) cancel(job);
  if (stale) throw new Error('Simulation job is stale. Start a new batch for this draft.');
  return { report: { jobId, revision, status: job.status, total: job.total, ...job.progress, ...job.summary, error: job.error }, link: job.link };
}
