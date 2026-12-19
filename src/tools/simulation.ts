import { z } from 'zod';
import { compactReport, readBatch, startBatch } from '../batches.js';
import { previewLink } from '../media.js';
import { knownControls, playtestSchema, scenarioFields } from '../scenario.js';
import { saveSource } from '../session.js';
import { MAX_CASES, parameterCombinations, simulateBatch } from '../simulation.js';
import { detail, READ, type Register, text, UNTRUSTED } from './shared.js';

const { seed, setup, watch, stopWhen } = scenarioFields;
const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,31}$/);
const parameters = z.record(name, z.array(z.union([z.number().finite(), z.boolean()])).min(1).max(64)).optional();

export const simulationTools: Register = (server, session) => {
  server.registerTool('simulate_batch', {
    description: `Run cases or a grid of Lua globals, optionally crossed with seeds. setup runs after assigning parameters. Watch numeric samples, group by parameter names and tally each game's final outcome expression. playtest checks assertions, progress stalls and goals with optional seeded player 1 actions. Failed cases are excluded from outcomes. Defaults to 32 cases. action=start runs up to 4096 cases in background, then status or cancel with jobId. Finished jobs link the JSON report. Set only=[indexes] to rerun specific zero-based cases. Only skipDraw for games whose _draw and _scanline have no side effects. ${UNTRUSTED}`,
    inputSchema: {
      action: z.enum(['run', 'start', 'status', 'cancel']).default('run'), jobId: z.string().min(1).max(64).optional(),
      only: z.array(z.number().int().min(0).max(MAX_CASES - 1)).min(1).max(MAX_CASES).optional(),
      source: saveSource.default('draft'), frames: z.number().int().min(1).max(7200).default(600),
      cases: z.array(z.object({ seed, setup, label: z.string().max(40).optional() }).strict()).min(1).max(128).optional(),
      parameters, seeds: z.array(seed.unwrap()).min(1).max(256).optional(), setup, watch, stopWhen, playtest: playtestSchema,
      groupBy: z.array(name).min(1).max(4).optional(), outcome: z.string().min(1).max(120).optional(),
      seconds: z.number().min(0.5).max(15).default(10), detail: detail.default('summary'),
      skipDraw: z.boolean().default(false), report: z.boolean().default(false),
    }, annotations: READ,
  }, async ({ action, jobId, source, cases, parameters, seeds, only, detail, report, ...options }) => {
    if (action === 'status' || action === 'cancel') {
      if (!jobId) throw new Error('Supply the jobId returned by start');
      const { revision } = await session.save();
      const result = readBatch(session.scope, revision, jobId, action === 'cancel');
      const answer = text(result.report);
      return result.link ? { content: [...answer.content, result.link] } : answer;
    }
    if (jobId) throw new Error('A jobId is only used for status or cancel');
    if (cases && parameters) throw new Error('Give cases or parameters, not both');
    if (seeds && cases?.some(item => item.seed !== undefined)) throw new Error('Choose a seed list or individual case seeds');
    if (options.groupBy?.some(key => !parameters || !Object.hasOwn(parameters, key))) throw new Error('Group by parameter names from the grid');
    if (new Set([...(options.watch ?? []), ...(options.outcome ? [options.outcome] : [])]).size > 16)
      throw new Error('Choose at most 16 watches including the outcome');
    const limit = action === 'start' || only ? MAX_CASES : 32;
    const selected = parameters ? parameterCombinations(parameters, limit) : cases ?? [{}];
    if (selected.length * (seeds?.length ?? 1) > limit) throw new Error(`Batch exceeds the ${limit}-case limit`);
    const all = seeds ? selected.flatMap(item => seeds.map(seed => ({ ...item, seed }))) : selected;
    if (only && (new Set(only).size !== only.length || only.some(index => index >= all.length)))
      throw new Error('Choose distinct, zero-based case indexes inside the supplied grid');
    const request = { ...options, cases: only ? only.map(index => ({ ...all[index]!, index })) : all };
    if (action === 'run' && request.cases.length > 32) throw new Error('Use action=start for more than 32 cases');
    if (options.groupBy && parameters && options.groupBy.reduce((size, name) => size * parameters[name]!.length, 1) > 256)
      throw new Error('Choose groupBy columns yielding at most 256 groups');
    const { snapshot, revision } = options.playtest?.actions ? await session.read(source, (game, save) => {
      knownControls(game.actions.map(action => action.name), [], options.playtest);
      return save;
    }) : await session.save(source);
    if (action === 'start') return text(startBatch(session.scope, revision, snapshot, request).report);
    const full = await simulateBatch(snapshot, request);
    const answer = text(detail === 'normal' ? full : compactReport(full));
    return report ? { content: [...answer.content, previewLink(session, revision, 'json', Buffer.from(JSON.stringify(full)))] } : answer;
  });
};
