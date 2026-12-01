import { type ChangeItem, type EditableGame, fileDiffs, inputId } from '@naucto/engine/headless';

/** A change as the assistant is told it: what the Diff lists, in plain data and kept short. */
export function describe(item: ChangeItem, before: EditableGame, after: EditableGame): Record<string, unknown> {
  const base = { key: item.key, editor: item.editor, kind: item.kind };
  switch (item.type) {
    case 'code-file': return { ...base, file: item.name, lines: (item.after || item.before).split('\n').length };
    case 'code-name': case 'sheet-name': case 'map-name': return { ...base, renamed: [item.before, item.after] };
    case 'code-hunk': {
      const file = after.files.find(held => held.id === item.fileId);
      const rows = fileDiffs(before, after).get(item.fileId)?.rows.slice(item.hunk.start, item.hunk.end) ?? [];
      const lines = rows.flatMap(row => row.kind === 'same' ? [] : [...(row.left ? [`-${row.left.text}`] : []), ...(row.right ? [`+${row.right.text}`] : [])]);
      return { ...base, file: file?.name, fileId: item.fileId, line: rows[0]?.right?.number ?? rows[0]?.left?.number, diff: lines.slice(0, 40).join('\n').slice(0, 4000), ...(lines.length > 40 ? { more: lines.length - 40 } : {}) };
    }
    case 'sheet': case 'map': return { ...base, [item.type]: item.name };
    case 'sheet-size': case 'map-size': return { ...base, id: item.id, before: item.before, after: item.after };
    case 'sheet-cell': return { ...base, sheetId: item.sheetId, sprite: item.sprite, pixels: item.after.filter((pixel, i) => pixel !== item.before[i]).length };
    case 'sheet-flags': return { ...base, sheetId: item.sheetId, sprite: item.sprite, before: item.before, after: item.after };
    case 'palette': return { ...base, index: item.index, before: item.before, after: item.after };
    case 'map-area': return { ...base, mapId: item.mapId, bounds: item.bounds, tiles: item.cells.length / 4 };
    case 'net': return { ...base, path: item.path, before: item.before, after: item.after };
    case 'sound': return { ...base, part: item.part, id: item.id, name: item.name };
    case 'sound-field': return { ...base, part: item.part, id: item.id, name: item.name, setting: item.field, before: item.before ?? null, after: item.after ?? null };
    case 'sound-note': case 'sound-block': return { ...base, part: item.part, id: item.id, name: item.name, before: item.before, after: item.after };
    case 'action': return { ...base, action: (item.after ?? item.before)?.name, before: action(item.before), after: action(item.after) };
  }
}
const action = (held: { label: string; inputs: readonly Parameters<typeof inputId>[0][] } | null) => held && { label: held.label, inputs: held.inputs.map(inputId) };
