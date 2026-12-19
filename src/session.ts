import { createHash } from 'node:crypto';
import { openState, type EditableGame } from '@naucto/engine/headless';
import { z } from 'zod';
import { ArtifactStore } from './artifacts.js';
import type { Operation } from './operations.js';

export const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
export const stateHash = (state: string): string => sha(Buffer.from(state, 'base64'));

export const saveSource = z.enum(['draft', 'base', 'latest']);
export type SaveSource = z.infer<typeof saveSource>;
const stateSchema = z.object({ revision: z.number().int(), snapshot: z.string(), updatedAt: z.string().nullable() });
export type Save = z.infer<typeof stateSchema> & { source: SaveSource };
/** What a write answers: the revision it made. Its own document is not sent back. */
const writtenSchema = z.object({ revision: z.number().int(), updatedAt: z.string().nullable() });

/** A write as the Backend takes it: the revision read, and the documents as files. */
function writeForm(revision: number, draft: string, base?: string): FormData {
  const form = new FormData();
  form.set('revision', String(revision));
  form.set('draft', new Blob([Buffer.from(draft, 'base64')]), 'draft');
  if (base !== undefined) form.set('base', new Blob([Buffer.from(base, 'base64')]), 'base');
  return form;
}

export type Call = (path: string, body?: unknown, asProject?: string) => Promise<unknown>;

/* ---------------------------------------------------------------- undo */

interface Past { snapshot: string; base?: string; /** The revision that write replaced, and the one it made. */ from: number; made: number }

/**
 * What the assistant's last writes replaced, so one can be taken back. Kept in this process only:
 * a restart forgets it, and so does anything else moving the save on (a review, another client).
 */
class History {
  private readonly held = new Map<string, Past[]>();
  private bytes = 0;

  constructor(private readonly depth = 10, private readonly budget = 200 * 1024 * 1024) {}

  push(key: string, past: Past): void {
    const list = this.held.get(key) ?? [];
    this.held.delete(key);
    this.held.set(key, list);
    list.push(past);
    this.bytes += size(past);
    if (list.length > this.depth) this.bytes -= size(list.shift()!);
    for (const [oldest, entries] of this.held) {
      if (this.bytes <= this.budget) break;
      this.held.delete(oldest);
      for (const each of entries) this.bytes -= size(each);
    }
  }

  /** The write to take back, while `revision` is still the one it made. */
  last(key: string, revision: number): Past | null {
    const past = this.held.get(key)?.at(-1);
    return past?.made === revision ? past : null;
  }

  /** Forgets the last write, and lets the one before it be undone from `revision`. */
  pop(key: string, revision: number): void {
    const list = this.held.get(key);
    const past = list?.pop();
    if (past) this.bytes -= size(past);
    const next = list?.at(-1);
    if (!past || !next) return;
    if (next.made === past.from) { next.made = revision; return; }
    // Something else moved the save on between the two: undoing further would take that back too.
    for (const each of list!.splice(0)) this.bytes -= size(each);
  }

  depthOf(key: string): number { return this.held.get(key)?.length ?? 0; }
}
const size = (past: Past): number => past.snapshot.length + (past.base?.length ?? 0);
const history = new History();
// The HTTP server creates a new session on each call. Only detached edits outlive a preview.
const patches = new ArtifactStore<Operation>();

/* ---------------------------------------------------------------- one project */

/**
 * The assistant's own save of one project, and the user's saves beside it. Every reading and every
 * write of a game goes through the engine's `openState`: nothing here knows how a save is made.
 */
export class ProjectSession {
  constructor(private readonly call: Call, private readonly key: () => string) {}

  /** Used internally by short-lived media and debugging sessions. */
  get scope(): string { return this.key(); }

  storePatch(revision: number, operation: Operation): string {
    return patches.put(this.key(), revision, 'patch', operation);
  }

  resolvePatches(revision: number, ids: string[]): Operation[] {
    if (new Set(ids).size !== ids.length) throw new Error('Supply each patch only once');
    return ids.map(id => patches.get(this.key(), revision, id, 'patch'));
  }

  async save(source: SaveSource = 'draft'): Promise<Save> {
    return { source, ...stateSchema.parse(await this.call(`workspace?source=${source}`)) };
  }

  /** Several states of one and the same revision: one written in between starts the reading again. */
  async saves<const S extends readonly SaveSource[]>(...sources: S): Promise<{ [K in keyof S]: Save }> {
    for (let left = 3; left > 0; left--) {
      const saves = await Promise.all(sources.map(source => this.save(source)));
      if (saves.every(save => save.revision === saves[0]!.revision)) return saves as { [K in keyof S]: Save };
    }
    throw new Error('The AI save keeps changing while it is read; try again');
  }

  /** Reads a game; it is closed once `use` answered, so nothing of it may be kept. */
  async read<T>(source: SaveSource, use: (game: EditableGame, save: Save) => T | Promise<T>): Promise<T> {
    const save = await this.save(source);
    const open = openState(save.snapshot);
    try { return await use(open.game, save); } finally { open.close(); }
  }

  /**
   * Edits the draft in one write, or not at all when `change` throws. A write made against a save
   * that moved on meanwhile is refused by the Backend.
   */
  async edit<T extends object>(change: (game: EditableGame) => T | void, expected?: number): Promise<T & { revision: number; hash: string }> {
    const current = await this.save('draft');
    if (expected !== undefined && current.revision !== expected) throw new Error('AI save changed; read it again');
    const open = openState(current.snapshot);
    try {
      // Each of the engine's edits is a transaction of its own: inside one, a game does not show yet
      // what was just made. All of them still reach the Backend as one save, or none does.
      const out = change(open.game);
      const written = await this.write(current, open.save());
      return { ...(out ?? {}) as T, ...written };
    } finally { open.close(); }
  }

  /** Replaces the draft, and its base where one is given. */
  async write(current: Save, snapshot: string, base?: { before: string; after: string }): Promise<{ revision: number; hash: string }> {
    const answer = writtenSchema.parse(await this.call('workspace', writeForm(current.revision, snapshot, base?.after)));
    history.push(this.key(), { snapshot: current.snapshot, base: base?.before, from: current.revision, made: answer.revision });
    // A saved project may hold megabytes of samples: its bytes are never sent back by a write.
    return { revision: answer.revision, hash: stateHash(snapshot) };
  }

  async undo(): Promise<{ revision: number; hash: string; undoable: number }> {
    const current = await this.save('draft');
    const past = history.last(this.key(), current.revision);
    if (!past) throw new Error('Nothing to undo: this service has no write of yours that made the current revision (a review, another client or a restart came in between)');
    const answer = writtenSchema.parse(await this.call('workspace', writeForm(current.revision, past.snapshot, past.base)));
    history.pop(this.key(), answer.revision);
    return { revision: answer.revision, hash: stateHash(past.snapshot), undoable: history.depthOf(this.key()) };
  }
}
