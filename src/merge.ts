import { createHash } from 'node:crypto';
import { AI_KEYS, EditableGame, KEYS, decodeState, encodeState } from '@naucto/engine/headless';
import * as Y from 'yjs';

/**
 * The three-way merge between the assistant's draft, the user save it started from (base) and the
 * latest user save, done here with the engine rather than on the server, which only keeps states.
 *
 * Units are coarse on purpose: a code file each, then whole banks for graphics, sound, input,
 * network and metadata. A sound or graphics bank holds references between its parts (a pattern
 * naming an instrument, a map naming sprites), which a finer merge could break.
 */

type Node = { kind: 'map'; entries: [string, Node][] } | { kind: 'array'; items: Node[] } | { kind: 'text'; text: string } | { kind: 'value'; value: unknown };
type Units = Record<string, Node>;
export type Choice = 'draft' | 'latest';
export interface SaveDifference { id: string; draftChanged: boolean; latestChanged: boolean; conflict: boolean }

const TEXTS = [KEYS.projectName, KEYS.shortDescription, KEYS.longDescription, KEYS.iconUrl, KEYS.projectTags];
const GROUPS: Record<string, string[]> = {
  graphics: [KEYS.palette, KEYS.sheets, KEYS.maps, AI_KEYS.catalog, AI_KEYS.levels],
  sound: [KEYS.instruments, KEYS.patterns, KEYS.songs, KEYS.sfx, KEYS.samples],
  input: [KEYS.actions],
  network: [KEYS.netPermissions],
  metadata: [KEYS.codeMeta, ...TEXTS],
};

const nodeOf = (value: unknown): Node => {
  if (value instanceof Y.Text) return { kind: 'text', text: value.toString() };
  if (value instanceof Y.Map) return { kind: 'map', entries: [...value.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, nodeOf(v)]) };
  if (value instanceof Y.Array) return { kind: 'array', items: value.toArray().map(nodeOf) };
  return { kind: 'value', value };
};
const valueOf = (node: Node): unknown => {
  switch (node.kind) {
    case 'map': return new Y.Map(node.entries.map(([k, v]) => [k, valueOf(v)]));
    case 'array': { const array = new Y.Array(); array.push(node.items.map(valueOf)); return array; }
    case 'text': return new Y.Text(node.text);
    case 'value': return node.value;
  }
};
const rootOf = (doc: Y.Doc, key: string): Y.Map<unknown> | Y.Array<unknown> | Y.Text =>
  key === KEYS.palette ? doc.getArray(key) : (TEXTS as string[]).includes(key) ? doc.getText(key) : doc.getMap(key);

const hashOf = (node: Node | undefined): string => createHash('sha256').update(JSON.stringify(node ?? null)).digest('hex');

function unitsOf(state: string): Units {
  const doc = decodeState(state);
  try {
    const units: Units = Object.create(null) as Units;
    for (const [id, file] of doc.getMap(KEYS.codeFiles)) units[`code:${id}`] = nodeOf(file);
    for (const [group, keys] of Object.entries(GROUPS)) units[group] = { kind: 'map', entries: keys.map(key => [key, nodeOf(rootOf(doc, key))]) };
    return units;
  } finally { doc.destroy(); }
}

/** Every unit that differs from the base on either side, and whether both changed it differently. */
export function differences(base: string, draft: string, latest: string): SaveDifference[] {
  const b = unitsOf(base), d = unitsOf(draft), l = unitsOf(latest);
  return [...new Set([...Object.keys(b), ...Object.keys(d), ...Object.keys(l)])].sort().map(id => {
    const draftChanged = hashOf(b[id]) !== hashOf(d[id]);
    const latestChanged = hashOf(b[id]) !== hashOf(l[id]);
    return { id, draftChanged, latestChanged, conflict: draftChanged && latestChanged && hashOf(d[id]) !== hashOf(l[id]) };
  }).filter(diff => diff.draftChanged || diff.latestChanged);
}

/** `target` with the units of `changes` put in, through the engine's restore so the history stays its own. */
function overlay(target: string, changes: Record<string, Node | null>): string {
  const doc = decodeState(target);
  const scratch = decodeState(target);
  try {
    for (const [id, node] of Object.entries(changes)) {
      if (id.startsWith('code:')) {
        const files = scratch.getMap(KEYS.codeFiles);
        if (node) files.set(id.slice(5), valueOf(node)); else files.delete(id.slice(5));
        continue;
      }
      if (node?.kind !== 'map') continue;
      for (const [key, child] of node.entries) {
        const root = rootOf(scratch, key);
        if (root instanceof Y.Map && child.kind === 'map') { root.clear(); for (const [k, v] of child.entries) root.set(k, valueOf(v)); }
        else if (root instanceof Y.Text && child.kind === 'text') { root.delete(0, root.length); root.insert(0, child.text); }
        else if (root instanceof Y.Array && child.kind === 'array') { root.delete(0, root.length); root.insert(0, child.items.map(valueOf)); }
      }
    }
    // The AI's own maps are not restored by the game; they are copied as they are.
    for (const key of Object.values(AI_KEYS)) {
      const from = scratch.getMap(key), to = doc.getMap(key);
      for (const k of [...to.keys()]) if (!from.has(k)) to.delete(k);
      for (const [k, v] of from) to.set(k, v instanceof Y.AbstractType ? v.clone() : v);
    }
    new EditableGame(doc).restoreFrom(Y.encodeStateAsUpdate(scratch));
    return encodeState(doc);
  } finally { doc.destroy(); scratch.destroy(); }
}

/**
 * The latest user save with the draft's own changes put back on it. A unit both sides changed
 * differently needs a resolution; without one nothing is merged and the conflicts come back.
 */
export function mergeSaves(base: string, draft: string, latest: string, resolutions: Record<string, Choice> = {}): { snapshot: string | null; conflicts: SaveDifference[] } {
  const diffs = differences(base, draft, latest);
  for (const id of Object.keys(resolutions)) {
    if (!diffs.some(diff => diff.id === id && diff.conflict)) throw new Error(`${id} is not a current conflict`);
  }
  const conflicts = diffs.filter(diff => diff.conflict && !(diff.id in resolutions));
  if (conflicts.length) return { snapshot: null, conflicts };
  const d = unitsOf(draft);
  const changes: Record<string, Node | null> = Object.create(null) as Record<string, Node | null>;
  for (const diff of diffs) {
    if (diff.draftChanged && (!diff.conflict || resolutions[diff.id] === 'draft')) changes[diff.id] = d[diff.id] ?? null;
  }
  return { snapshot: overlay(latest, changes), conflicts: [] };
}
