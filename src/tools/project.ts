import { type ChangeItem, computeChanges, DIFF_EDITORS, type EditableGame, mergeThreeWay, openState, readNetRules, SpritesRenumberedError } from '@naucto/engine/headless';
import { z } from 'zod';
import { describe } from '../describe.js';
import { analyzeProject } from '../analysis.js';
import { saveSource, sha, stateHash } from '../session.js';
import { applyOperations, saveProjectSchema } from '../operations.js';
import { type Detail, detail, fileOf, READ, type Register, text, UNTRUSTED } from './shared.js';

const LISTED = 100;

/** Opens several states at once and closes them all. */
function withGames<T>(states: string[], use: (...games: EditableGame[]) => T): T {
  const opened = states.map(state => openState(state));
  try { return use(...opened.map(open => open.game)); } finally { for (const open of opened) open.close(); }
}
function listing(items: ChangeItem[], before: EditableGame, after: EditableGame, mode: Detail, offset = 0) {
  if (mode === 'summary') {
    // The engine already groups changes by file, sheet, map, sound or network path.
    const editors = new Map<string, number>(), containers = new Map<string, number>();
    for (const { editor, container } of items) {
      editors.set(editor, (editors.get(editor) ?? 0) + 1);
      containers.set(container, (containers.get(container) ?? 0) + 1);
    }
    const end = offset + 20;
    return {
      total: items.length, byEditor: Object.fromEntries(editors), byContainer: Object.fromEntries([...containers].slice(offset, end)),
      ...(containers.size > end ? { nextOffset: end } : {}),
    };
  }
  return {
    total: items.length,
    changes: items.slice(offset, offset + LISTED).map(item => describe(item, before, after)),
    ...(items.length > offset + LISTED ? { nextOffset: offset + LISTED } : {}),
  };
}

export const projectTools: Register = (server, session) => {
  server.registerTool('read_project', {
    description: `Inventory of the selected save (AI draft by default), revision and hash. Summary gives counts. Set analyze=true for missing and duplicate assets, dependencies, sheet usage, unused candidates and nested drawing loops. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), detail, analyze: z.boolean().default(false) },
    annotations: READ,
  }, async ({ source, detail, analyze }) => session.read(source, (game, save) => {
    const metadata = { snapshotHash: stateHash(save.snapshot), revision: save.revision, source };
    const netPermissions = readNetRules(game.netPermissions).declared.size;
    const analysis = analyze ? { analysis: analyzeProject(game) } : {};
    if (detail === 'summary') return text({
      ...metadata, netPermissions,
      counts: {
        code: game.files.length, sheets: game.sheets.length, maps: game.maps.length, controls: game.actions.length,
        instruments: game.getInstruments().size, patterns: game.getPatterns().size, songs: game.getSongs().size,
        sfx: game.getSfx().size, samples: game.getSamples().size,
      }, ...analysis,
    });
    return text({
      ...metadata,
      palette: game.palette,
      code: game.files.map(f => ({ id: f.id, name: f.name, lines: f.text.toString().split('\n').length, characters: f.text.length })),
      sheets: game.sheets.map(s => ({ id: s.id, name: s.name, width: s.width, height: s.height, firstSprite: s.base })),
      maps: game.maps.map((m, i) => ({ id: m.id, name: m.name, width: m.width, height: m.height, luaIndex: i + 1, placedTiles: m.tiles.filter(Boolean).length })),
      controls: game.actions.map(action => action.name),
      instruments: [...game.getInstruments().keys()],
      patterns: [...game.getPatterns().keys()],
      songs: Object.fromEntries([...game.getSongs()].map(([slot, song]) => [slot, song.name])),
      sfx: Object.fromEntries([...game.getSfx()].map(([slot, sfx]) => [slot, sfx.name])),
      samples: [...game.getSamples().keys()],
      netPermissions, ...analysis,
    });
  }));

  server.registerTool('read_save', {
    description: `Native save (base64) and revision. Summary replaces the save with its size and hash. draft is the AI's working copy, base the common ancestor, latest the last user save. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), detail }, annotations: READ,
  }, async ({ source, detail }) => {
    const save = await session.save(source);
    if (detail === 'normal') return text(save);
    const { snapshot, ...metadata } = save;
    const bytes = Buffer.from(snapshot, 'base64');
    return text({ ...metadata, bytes: bytes.length, snapshotHash: sha(bytes) });
  });

  server.registerTool('list_changes', {
    description: `Draft changes as the editor's Diff lists them. Summary counts by editor and container (20 containers per page). Compare against "base" (default) or "latest" (user save). Check before reporting changes. ${UNTRUSTED}`,
    inputSchema: { against: z.enum(['base', 'latest']).default('base'), editor: z.enum(DIFF_EDITORS as unknown as [string, ...string[]]).optional(), offset: z.number().int().min(0).default(0), detail },
    annotations: READ,
  }, async ({ against, editor, offset, detail }) => {
    const [from, draft] = await session.saves(against, 'draft');
    return text(withGames([from.snapshot, draft.snapshot], (before, after) => ({
      revision: draft.revision, against,
      ...listing(computeChanges(before!, after!).filter(item => !editor || item.editor === editor), before!, after!, detail, offset),
    })));
  });

  server.registerTool('compare_saves', {
    description: `What you and the user each changed and the conflicts a merge would ask about. Summary counts changes and conflicts. Writes nothing. ${UNTRUSTED}`,
    inputSchema: { detail }, annotations: READ,
  }, async ({ detail }) => {
    const [base, draft, latest] = await session.saves('base', 'draft', 'latest');
    const sides = withGames([base.snapshot, draft.snapshot, latest.snapshot], (b, d, l) => ({
      yours: listing(computeChanges(b!, d!), b!, d!, detail), theirs: listing(computeChanges(b!, l!), b!, l!, detail),
    }));
    let merge: { mergeable: boolean; conflicts?: unknown[]; conflictCount?: number; reason?: string };
    try {
      const { conflicts } = mergeThreeWay({ base: base.snapshot, draft: draft.snapshot, latest: latest.snapshot });
      merge = detail === 'summary' ? { mergeable: true, conflictCount: conflicts.length } : { mergeable: true, conflicts };
    } catch (error) {
      if (!(error instanceof SpritesRenumberedError)) throw error;
      merge = { mergeable: false, reason: `${error.message}. Start again from the user's save with reset_draft.` };
    }
    return text({ revision: draft.revision, latestHash: stateHash(latest.snapshot), ...merge, ...sides });
  });

  server.registerTool('merge_latest_save', {
    description: 'Bring the latest user save into the AI draft with a three-way merge, part by part as the Diff lists them (code line by line, maps tile by tile). Unresolved conflicts return without writing: answer each one\'s key with draft or latest. The user project is never changed.',
    inputSchema: { revision: z.number().int().positive(), latestHash: z.string().regex(/^[a-f0-9]{64}$/), resolutions: z.record(z.enum(['draft', 'latest'])).default({}) },
  }, async ({ revision, latestHash, resolutions }) => {
    const [base, draft, latest] = await session.saves('base', 'draft', 'latest');
    if (draft.revision !== revision) throw new Error('AI save changed; read it again');
    if (stateHash(latest.snapshot) !== latestHash) throw new Error('User save changed; compare again before merging');
    const merged = mergeThreeWay({ base: base.snapshot, draft: draft.snapshot, latest: latest.snapshot }, resolutions);
    if (!merged.state) return text({ revision, merged: false, conflicts: merged.conflicts });
    // The latest user save becomes the base: what the draft now starts from.
    const written = await session.write(draft, merged.state, { before: base.snapshot, after: latest.snapshot });
    return text({ ...written, merged: true, conflicts: [] });
  });

  server.registerTool('reset_draft', {
    description: 'Throw your draft away and start again from the user\'s latest save. Everything not reviewed yet is dropped; undo_last_write takes it back while this service still holds it. Only when asked to, or when a merge is impossible.',
    inputSchema: { discard: z.literal(true) }, annotations: { destructiveHint: true },
  }, async () => {
    const [base, draft, latest] = await session.saves('base', 'draft', 'latest');
    return text(await session.write(draft, latest.snapshot, { before: base.snapshot, after: latest.snapshot }));
  });

  server.registerTool('undo_last_write', {
    description: 'Take back your last write to the draft (an edit, a merge or a reset). Refused when anything else moved the draft on since. Up to ten writes, while the service runs.',
  }, async () => text(await session.undo()));

  server.registerTool('save_project', {
    description: 'Write the AI draft at the given revision. Supply exactly one of patches (up to 32 preview IDs), operations (checked code, pixels or tiles), or snapshot (native base64). All or none. Preview again if an ID expired or the draft changed.',
    inputSchema: saveProjectSchema.shape,
  }, async ({ revision, snapshot, operations, patches }) => {
    if ([snapshot, operations, patches].filter(value => value !== undefined).length !== 1) throw new Error('Supply exactly one of snapshot, operations or patches');
    if (operations || patches) return text(await session.edit(game => {
      applyOperations(game, operations ?? session.resolvePatches(revision, patches!), fileOf);
    }, revision));
    const current = await session.save('draft');
    if (current.revision !== revision) throw new Error('AI save changed; read it again');
    openState(snapshot!).close();
    return text(await session.write(current, snapshot!));
  });
};
