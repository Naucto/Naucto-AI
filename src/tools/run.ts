import { MAX_PLAYERS, openState } from '@naucto/engine/headless';
import { z } from 'zod';
import type { Canvas } from '../render.js';
import { captureGame, captureSchema, contactSheet } from '../capture.js';
import { compareShots } from '../comparison.js';
import { debugActions, debugGame } from '../debug.js';
import { previewLink } from '../media.js';
import { recordGame, recordSchema } from '../recording.js';
import { knownControls, playtestSchema, scenarioFields } from '../scenario.js';
import { runGame, runPlayers } from '../runner.js';
import { saveSource, type ProjectSession } from '../session.js';
import { detail, READ, type Register, text, UNTRUSTED, withPicture } from './shared.js';

const frame = z.number().int().min(1).max(3600);

const controls = z.array(z.object({
  action: z.string().max(24), from: frame, to: frame, player: z.number().int().min(1).max(MAX_PLAYERS).default(1),
}).strict()).max(100).default([]);
const inputs = (hold: z.infer<typeof controls>) => hold.map(({ player, ...each }) => ({ ...each, player: player - 1 }));
const network = z.object({
  latencyFrames: z.number().int().min(1).max(60).optional(), jitterFrames: z.number().int().min(0).max(30).optional(),
  packetLoss: z.number().min(0).max(1).optional(), seed: scenarioFields.seed,
  outages: z.array(z.object({ from: frame, to: frame }).strict()).max(16).optional(),
}).strict();

const output = z.enum(['inline', 'resource']).default('inline');
function preview(session: ProjectSession, revision: number, picture: Canvas | undefined | null, report: object, mode: string) {
  if (!picture) return text(report);
  if (mode === 'inline') return withPicture(picture, report);
  return { content: [...text(report).content, previewLink(session, revision, 'png', picture.png())] };
}

export const runTools: Register = (server, session) => {
  server.registerTool('run_game', {
    description: `Play at 60 Hz with scripted controls. Default headless run returns errors, prints and draw calls. Add capture.frames for real WebGL screenshots, record for MP4 (600 frames) or silent GIF (180). Use output=resource for PNG links. Optional temporary Lua setup runs after _init. Watch expressions and stopWhen run after _update. playtest checks assertions, stalls (progress), goals and optional seeded actions for player 1. profile=true returns phase timings, slow frames and sampled Lua lines. Summary trims logs. ${UNTRUSTED}`,
    inputSchema: {
      source: saveSource.default('draft'), frames: frame.default(120), hold: controls,
      draws: z.number().int().min(0).max(300).default(40), detail,
      capture: captureSchema.optional(), record: recordSchema.optional(), output, ...scenarioFields,
      playtest: playtestSchema, profile: z.boolean().optional(),
    }, annotations: READ,
  }, async ({ source, frames, hold, draws, detail, capture, record, output, profile, ...scenario }) => {
    const save = await session.read(source, (game, save) => {
      knownControls(game.actions.map(action => action.name), hold, scenario.playtest);
      return save;
    });
    const { snapshot } = save;
    const options = { frames, held: inputs(hold), profile,
      scenario: Object.values(scenario).some(value => value !== undefined) ? scenario : undefined };
    if (!capture && !record) return text(await runGame(snapshot, { ...options, draws, detail }));
    const selected = capture ?? (record && detail === 'normal' ? captureSchema.parse({ frames: [1] }) : undefined);
    const { shots, video, ...result } = record
      ? await recordGame(snapshot, { ...options, capture: selected }, record)
      : { ...await captureGame(snapshot, { ...options, capture }), video: null };
    const report = { ...result, console: detail === 'summary' ? result.console.slice(-5) : result.console,
      captured: shots.map(shot => shot.frame), revision: save.revision };
    const picture = selected && shots.length ? contactSheet(shots, selected) : undefined;
    const answer = preview(session, save.revision, picture, report, output);
    return video ? { content: [...answer.content, previewLink(session, save.revision, record?.format ?? 'mp4', video)] } : answer;
  });

  server.registerTool('compare_runs', {
    description: `Run the same inputs and seeded Lua scenario against base or latest and the draft. Returns before, after and changed pixels for each requested frame, with counts, bounds, color and watch changes and estimated mean tick timings. ${UNTRUSTED}`,
    inputSchema: {
      against: z.enum(['base', 'latest']).default('base'), frames: z.array(frame).min(1).max(6), hold: controls, output, ...scenarioFields,
    }, annotations: READ,
  }, async ({ against, frames, hold, output, ...scenario }) => {
    const [other, draft] = await session.saves(against, 'draft');
    const capture = captureSchema.parse({ frames });
    const run = async (snapshot: string) => {
      const open = openState(snapshot);
      try { knownControls(open.game.actions.map(control => control.name), hold); } finally { open.close(); }
      const end = frames.at(-1)!;
      const { shots, console, ...report } = await captureGame(snapshot, {
        frames: end, held: inputs(hold), capture, scenario: { ...scenario, seed: scenario.seed ?? 1 },
      });
      return { shots, report: { ...report, console: console.slice(-5) } };
    };
    const before = await run(other.snapshot);
    const after = await run(draft.snapshot);
    const { picture, ...diff } = compareShots(before.shots, after.shots);
    const stateChanges = (scenario.watch ?? []).flatMap(expression => {
      const first = before.report.metrics?.[expression], second = after.report.metrics?.[expression];
      return JSON.stringify(first) === JSON.stringify(second) ? [] : [{ expression, before: first ?? null, after: second ?? null }];
    });
    const report = {
      revision: draft.revision, against, before: before.report, after: after.report, ...diff, stateChanges,
      unmatched: frames.filter(frame => !diff.changes.some(pair => pair.frame === frame)),
      meanTickDeltaMs: Math.round((after.report.meanTickMs - before.report.meanTickMs) * 1000) / 1000,
    };
    return preview(session, draft.revision, picture, report, output);
  });

  server.registerTool('debug_session', {
    description: `Start or step a seeded draft VM with relative holds. Set stopWhen to pause on a condition. Name a checkpoint or rewind by frames or checkpoint. Use watch to replace expressions. Capture current or selected past frames via WebGL. Replay rebuilds from seed and input history, discarding future inputs on rewind. Stop to release. Expires after 60 idle seconds or 3600 frames. ${UNTRUSTED}`,
    inputSchema: {
      action: z.enum(debugActions), sessionId: z.string().min(1).max(64).optional(),
      frames: z.number().int().min(1).max(3600).default(1), hold: controls, ...scenarioFields,
      checkpoint: z.string().trim().min(1).max(40).optional(), capture: captureSchema.optional(), output,
    }, annotations: READ,
  }, async ({ hold, output, ...command }) => {
    if ((command.action === 'start' || command.action === 'step') && command.frames > 600)
      throw new Error('Advance at most 600 frames per step');
    const result = await debugGame(session, { ...command, held: inputs(hold) });
    return 'picture' in result && result.picture ? preview(session, result.report.revision, result.picture, result.report, output) : text(result.report);
  });

  server.registerTool('run_multiplayer', {
    description: `Simulate 2–4 consoles. Optional network adds delay, jitter, seeded packet loss and outage windows. Default is reliable one-frame delivery. The game calls net.host() and net.join(). Script controls with hold and set start/leave frames. A player disconnects at from and boots a fresh console at to. Script the join input again. Returns errors, prints, roles, IDs, net.state, events and differences from the host. Summary keeps counts and up to five logs, events and differing paths. ${UNTRUSTED}`,
    inputSchema: {
      source: saveSource.default('draft'), frames: frame.default(300),
      players: z.array(z.object({
        hold: z.array(z.object({ action: z.string().max(24), from: frame, to: frame }).strict()).max(100).default([]),
        start: frame.default(1), leave: frame.optional(),
        disconnects: z.array(z.object({ from: frame, to: frame }).strict()).max(16).optional(),
      }).strict()).min(2).max(4),
      detail, network: network.optional(),
    },
    annotations: READ,
  }, async ({ source, frames, players, network, detail: level }) => {
    if (network?.outages?.some(({ from, to }) => from > to)) throw new Error('An outage must end at or after its first frame');
    for (const { start, leave, disconnects } of players) {
      if (leave !== undefined && leave <= start) throw new Error('A player leaves after they start');
      let last = start;
      for (const { from, to } of disconnects ?? []) {
        if (from <= last || to <= from || to > frames || (leave !== undefined && to >= leave))
          throw new Error('Disconnect windows must be ordered, separated and within play, with a later restart frame');
        last = to;
      }
    }
    const { snapshot } = await session.read(source, (game, save) => {
      knownControls(game.actions.map(action => action.name), players.flatMap(player => player.hold));
      return save;
    });
    return text(await runPlayers(snapshot, { frames, network, detail: level, players: players.map(({ hold, start, ...script }) => ({ held: hold, join: start, ...script })) }));
  });
};
