import { type ChangeItem, computeChanges, DIFF_EDITORS, type EditableGame, mergeThreeWay, openState, readNetRules, SpritesRenumberedError } from '@naucto/engine/headless';
import { z } from 'zod';
import { describe } from '../describe.js';
import { saveSource, stateHash } from '../session.js';
import { applyOperations, saveProjectSchema } from '../operations.js';
import { fileOf, READ, type Register, text, UNTRUSTED } from './shared.js';

const LISTED = 100;

/** Opens several states at once and closes them all. */
function withGames<T>(states: string[], use: (...games: EditableGame[]) => T): T {
  const opened = states.map(openState);
  try { return use(...opened.map(open => open.game)); } finally { for (const open of opened) open.close(); }
}
const listing = (items: ChangeItem[], before: EditableGame, after: EditableGame, offset = 0) => ({
  total: items.length,
  changes: items.slice(offset, offset + LISTED).map(item => describe(item, before, after)),
  ...(items.length > offset + LISTED ? { nextOffset: offset + LISTED } : {}),
});

export const projectTools: Register = (server, session) => {
  server.registerTool('read_project', {
    description: `Summary of the selected save (AI draft by default), its revision and hash. Use the other read_* tools for contents. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft') },
    annotations: READ,
  }, async ({ source }) => session.read(source, (game, save) => text({
    snapshotHash: stateHash(save.snapshot), revision: save.revision, source,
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
    netPermissions: readNetRules(game.netPermissions).declared.size,
  })));

  server.registerTool('read_save', {
    description: `Read the full native save (base64) and revision. draft is the AI's isolated working copy; base is the common ancestor; latest is the last user save. Large: the read_* tools are what to use for contents. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft') }, annotations: READ,
  }, async ({ source }) => text(await session.save(source)));

  server.registerTool('list_changes', {
    description: `What your draft changes, change by change, exactly as the person reviewing it will see it in the editor's Diff. against: "base" (default) is what you started from, "latest" the user's last save. Check it before telling anyone what you did. ${UNTRUSTED}`,
    inputSchema: { against: z.enum(['base', 'latest']).default('base'), editor: z.enum(DIFF_EDITORS as unknown as [string, ...string[]]).optional(), offset: z.number().int().min(0).default(0) },
    annotations: READ,
  }, async ({ against, editor, offset }) => {
    const [from, draft] = await Promise.all([session.save(against), session.save('draft')]);
    return text(withGames([from.snapshot, draft.snapshot], (before, after) => ({
      revision: draft.revision, against,
      ...listing(computeChanges(before!, after!).filter(item => !editor || item.editor === editor), before!, after!, offset),
    })));
  });

  server.registerTool('compare_saves', {
    description: `What you and the user each changed since your draft started, and the conflicts a merge would ask about. Writes nothing. ${UNTRUSTED}`, annotations: READ,
  }, async () => {
    const [base, draft, latest] = await Promise.all([session.save('base'), session.save('draft'), session.save('latest')]);
    const sides = withGames([base.snapshot, draft.snapshot, latest.snapshot], (b, d, l) => ({
      yours: listing(computeChanges(b!, d!), b!, d!), theirs: listing(computeChanges(b!, l!), b!, l!),
    }));
    let merge: { mergeable: boolean; conflicts?: unknown[]; reason?: string };
    try {
      const { conflicts } = mergeThreeWay({ base: base.snapshot, draft: draft.snapshot, latest: latest.snapshot });
      merge = { mergeable: true, conflicts };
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
    const [base, draft, latest] = await Promise.all([session.save('base'), session.save('draft'), session.save('latest')]);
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
    const [base, draft, latest] = await Promise.all([session.save('base'), session.save('draft'), session.save('latest')]);
    return text(await session.write(draft, latest.snapshot, { before: base.snapshot, after: latest.snapshot }));
  });

  server.registerTool('undo_last_write', {
    description: 'Take back your last write to the draft (an edit, a merge or a reset). Refused when anything else moved the draft on since. Up to ten writes, while the service runs.',
  }, async () => text(await session.undo()));

  server.registerTool('save_project', {
    description: 'Save a batch of checked edits (code, pixels, tiles: each names what it expects to find, and the batch is refused whole on the first mismatch) or a full native base64 snapshot to the isolated AI draft. draw_sprite and transform_sprite return pixels operations for it. Give the current revision. For anything else use the write_* tools.',
    inputSchema: saveProjectSchema.shape,
  }, async ({ revision, snapshot, operations }) => {
    if ((snapshot !== undefined) === (operations !== undefined)) throw new Error('Supply exactly one of snapshot or operations');
    if (operations) return text(await session.edit(game => applyOperations(game, operations, fileOf), revision));
    const current = await session.save('draft');
    if (current.revision !== revision) throw new Error('AI save changed; read it again');
    openState(snapshot!).close();
    return text(await session.write(current, snapshot!));
  });
};
