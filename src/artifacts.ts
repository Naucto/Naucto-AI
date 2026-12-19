import { randomBytes } from 'node:crypto';

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 256;
const UNAVAILABLE = 'Artifact unavailable or stale. Please preview it again.';

export interface ArtifactStoreOptions {
  ttlMs?: number;
  maxBytes?: number;
  maxEntries?: number;
  now?: () => number;
}

interface Artifact<T> {
  scope: string;
  revision: number;
  kind: string;
  value: T;
  bytes: number;
  createdAt: number;
}

/** Stores detached preview data in memory. Treat the values as immutable after insertion. */
export class ArtifactStore<T> {
  private readonly ttlMs: number;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Artifact<T>>();
  private totalBytes = 0;

  constructor(options: ArtifactStoreOptions = {}) {
    this.ttlMs = positiveOption(options.ttlMs, DEFAULT_TTL_MS, 'ttlMs');
    this.maxBytes = positiveOption(options.maxBytes, DEFAULT_MAX_BYTES, 'maxBytes');
    this.maxEntries = positiveOption(options.maxEntries, DEFAULT_MAX_ENTRIES, 'maxEntries');
    this.now = options.now ?? Date.now;
  }

  put(scope: string, revision: number, kind: string, value: T): string {
    const now = this.now();
    this.cleanup(now);
    const bytes = value instanceof Uint8Array ? value.byteLength : Buffer.byteLength(JSON.stringify(value));
    if (bytes > this.maxBytes) throw new Error('Artifact exceeds the store byte limit. Preview a smaller result.');

    // Prefer this project's oldest previews so a busy project cannot flush everybody else's.
    for (const ownOnly of [true, false]) {
      for (const [id, artifact] of this.entries) {
        if (this.entries.size < this.maxEntries && this.totalBytes + bytes <= this.maxBytes) break;
        if (!ownOnly || artifact.scope === scope) this.remove(id, artifact);
      }
    }

    let id: string;
    do id = randomBytes(12).toString('base64url'); while (this.entries.has(id));
    this.entries.set(id, { scope, revision, kind, value, bytes, createdAt: now });
    this.totalBytes += bytes;
    return id;
  }

  get(scope: string, revision: number, id: string, kind: string): T {
    const now = this.now();
    this.cleanup(now);
    const artifact = this.entries.get(id);
    if (!artifact || artifact.scope !== scope || artifact.revision !== revision || artifact.kind !== kind) {
      throw new Error(UNAVAILABLE);
    }
    return artifact.value;
  }

  private cleanup(now: number): void {
    for (const [id, artifact] of this.entries) {
      if (now - artifact.createdAt >= this.ttlMs) this.remove(id, artifact);
    }
  }

  private remove(id: string, artifact: Artifact<T>): void {
    this.entries.delete(id);
    this.totalBytes -= artifact.bytes;
  }
}

function positiveOption(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) throw new RangeError(`${name} must be a positive integer`);
  return result;
}
