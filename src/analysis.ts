import { createRequire } from 'node:module';
import { SPRITE_SIZE, type EditableGame, type SoundLibraryPart } from '@naucto/engine/headless';
import { soundEntries, soundNeeds } from '@naucto/engine/sound';
import { sheetGrid } from './sprites.js';

const require = createRequire(import.meta.url);
const luaparse = require('luaparse') as { parse(source: string, options?: { locations?: boolean; luaVersion?: string }): LuaNode };
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_EXAMPLES = 20;

interface LuaNode { type?: string; [key: string]: unknown }
interface Reference { value: number; file: string; line: number; kind: string }

const bounded = <T>(values: T[]): T[] => values.slice(0, MAX_EXAMPLES);
const literal = (node: unknown): number | null => {
  if (!node || typeof node !== 'object') return null;
  const held = node as LuaNode;
  if (held.type === 'NumericLiteral' && typeof held.value === 'number') return held.value;
  return null;
};
const nameOf = (node: unknown): string | null => {
  if (!node || typeof node !== 'object') return null;
  const held = node as LuaNode;
  return held.type === 'Identifier' && typeof held.name === 'string' ? held.name : null;
};
const memberName = (node: unknown): { namespace: string; name: string } | null => {
  if (!node || typeof node !== 'object') return null;
  const held = node as LuaNode;
  if (held.type !== 'MemberExpression') return null;
  const base = nameOf(held.base), identifier = nameOf(held.identifier);
  return base && identifier ? { namespace: base, name: identifier } : null;
};
const lineOf = (node: LuaNode): number => {
  const loc = node.loc as { start?: { line?: number } } | undefined;
  return loc?.start?.line ?? 1;
};

const loops = new Set(['ForNumericStatement', 'ForGenericStatement', 'WhileStatement', 'RepeatStatement']);
const draws = new Set(['draw_sprite', 'draw_region', 'draw_map', 'rect', 'rectfill', 'circle', 'line', 'pixel', 'print', 'text', 'clear']);

/** Traverse each node once. A function defined in a loop need not execute in that loop. */
function walk(root: LuaNode, visit: (node: LuaNode, depth: number) => void): void {
  const pending: [unknown, number][] = [[root, 0]];
  while (pending.length) {
    const [current, depth] = pending.pop()!;
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) pending.push([current[i], depth]);
      continue;
    }
    const node = current as LuaNode;
    visit(node, depth);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'tokens' || key === 'comments') continue;
      const nested = key === 'body' && loops.has(node.type ?? '');
      pending.push([value, node.type === 'FunctionDeclaration' ? 0 : depth + Number(nested)]);
    }
  }
}

export function analyzeProject(game: EditableGame) {
  const warnings: string[] = [];
  let uncertain = false;
  const spritePixels = new Map<string, { sprite: number; sameAs: number[] }>();
  const nonemptySprites: number[] = [];
  for (const sheet of game.sheets) for (let sprite = sheet.base; sprite < sheet.base + sheet.count; sprite++) {
    if (sheet.isEmpty(sprite)) continue;
    nonemptySprites.push(sprite);
    const { x, y } = sheet.originOf(sprite);
    const key = Buffer.from(sheetGrid(sheet, x, y, SPRITE_SIZE, SPRITE_SIZE).pixels).toString('base64');
    const held = spritePixels.get(key);
    if (held) held.sameAs.push(sprite);
    else spritePixels.set(key, { sprite, sameAs: [] });
  }
  const duplicateNonempty = bounded([...spritePixels.values()].filter(group => group.sameAs.length > 0).map(group => ({ sprite: group.sprite, sameAs: bounded(group.sameAs), sameAsCount: group.sameAs.length })));

  const mapUsage = new Map<number, { count: number; maps: Set<string> }>();
  for (const map of game.maps) for (const sprite of map.tiles) if (sprite) {
    const held = mapUsage.get(sprite) ?? { count: 0, maps: new Set<string>() };
    held.count++;
    held.maps.add(map.name);
    mapUsage.set(sprite, held);
  }

  const luaSprite = new Map<number, { files: Set<string>; count: number }>();
  const library = soundEntries(game);
  const literalMusic = new Set<number>(), literalSfx = new Set<number>();
  let dynamicReferences = 0, spriteDynamicReferences = 0, soundDynamicReferences = 0, parsed = 0, invalid = 0, literalReferences = 0;
  const examples: Reference[] = [];
  const missingReferences: Reference[] = [];
  let missingReferenceCount = 0;
  const declarations = new Map<string, { file: string; line: number; name: string }>();
  const identifiers = new Map<string, number>();
  const nestedDraws: { file: string; line: number; call: string; depth: number }[] = [];
  let nestedDrawCount = 0;
  // One draw may use several cells. Bound repeated large rectangles across the whole save.
  let cellBudget = 100_000;
  const useSprite = (sprite: number, file: string) => {
    const held = luaSprite.get(sprite) ?? { files: new Set<string>(), count: 0 };
    held.files.add(file);
    held.count++;
    luaSprite.set(sprite, held);
  };
  for (const file of game.files) {
    const source = file.text.toString();
    if (Buffer.byteLength(source, 'utf8') > MAX_SOURCE_BYTES) {
      uncertain = true; warnings.push(`${file.name}: code exceeds analysis limit`); continue;
    }
    let ast: LuaNode;
    try { ast = luaparse.parse(source, { locations: true, luaVersion: '5.3' }); parsed++; }
    catch { invalid++; uncertain = true; warnings.push(`${file.name}: Lua could not be parsed`); continue; }
    walk(ast, (node, depth) => {
      // Counting all identifiers treats callbacks and references passed as values as uses.
      const id = nameOf(node);
      if (id) identifiers.set(id, (identifiers.get(id) ?? 0) + 1);
      if (node.type === 'FunctionDeclaration') {
        const name = nameOf(node.identifier);
        if (name && !name.startsWith('_')) declarations.set(name, { name: name.slice(0, 100), file: file.name, line: lineOf(node) });
      }
      if (node.type !== 'CallExpression') return;
      const called = memberName(node.base), args = Array.isArray(node.arguments) ? node.arguments : [];
      if (!called) return;
      if (depth >= 2 && called.namespace === 'gfx' && draws.has(called.name)) {
        nestedDrawCount++;
        if (nestedDraws.length < MAX_EXAMPLES) nestedDraws.push({ file: file.name, line: lineOf(node), call: called.name, depth });
      }
      const draw = called.namespace === 'gfx' && called.name === 'draw_sprite';
      const region = called.namespace === 'gfx' && called.name === 'draw_region';
      const mapSet = called.namespace === 'map' && called.name === 'set';
      const isSprite = draw || region || mapSet || (called.namespace === 'map' && called.name === 'flag');
      const isMusic = called.namespace === 'sound' && called.name === 'play_music';
      const isSfx = called.namespace === 'sound' && called.name === 'play_sfx';
      if (!isSprite && !isMusic && !isSfx) return;
      const dynamic = () => {
        dynamicReferences++;
        if (isSprite) spriteDynamicReferences++; else soundDynamicReferences++;
        uncertain = true;
      };
      // A pixel region need not start on a sprite boundary.
      if (region) return dynamic();
      const first = literal(args[mapSet ? 2 : 0]);
      if (first === null || !Number.isInteger(first)) return dynamic();
      literalReferences++;
      const ref = { value: first, file: file.name, line: lineOf(node), kind: isSprite ? 'sprite' : isMusic ? 'music' : 'sfx' };
      if (examples.length < MAX_EXAMPLES) examples.push(ref);
      if (isSprite) {
        useSprite(first, file.name);
        if (!game.sheetOf(first)) { missingReferenceCount++; if (missingReferences.length < MAX_EXAMPLES) missingReferences.push(ref); }
        if (!draw || args.length <= 3) return;
        const sheet = game.sheetOf(first);
        const w = literal(args[3]), h = args.length > 4 ? literal(args[4]) : 1;
        if (!sheet || !w || !h || !Number.isInteger(w) || !Number.isInteger(h)) return dynamic();
        const { x, y } = sheet.originOf(first);
        if (x + w * SPRITE_SIZE > sheet.width || y + h * SPRITE_SIZE > sheet.height || w * h > cellBudget) return dynamic();
        cellBudget -= w * h;
        for (let row = 0; row < h; row++) for (let col = 0; col < w; col++) {
          if (row || col) useSprite(first + row * sheet.cols + col, file.name);
        }
      } else if (isMusic) {
        literalMusic.add(first);
        if (!library.songs.has(String(first))) { missingReferenceCount++; if (missingReferences.length < MAX_EXAMPLES) missingReferences.push(ref); }
      } else {
        literalSfx.add(first);
        if (!library.sfx.has(String(first))) { missingReferenceCount++; if (missingReferences.length < MAX_EXAMPLES) missingReferences.push(ref); }
      }
    });
  }
  // Follow the same library edges the editor uses when checking a deletion.
  const needed = new Set<string>();
  const edges: { from: string; to: string }[] = [];
  let edgeCount = 0;
  for (const part of Object.keys(library) as SoundLibraryPart[]) {
    for (const [id, entry] of library[part]) for (const to of soundNeeds(part, entry)) {
      needed.add(to);
      edgeCount++;
      if (edges.length < MAX_EXAMPLES) edges.push({ from: part + ':' + id, to });
    }
  }
  const usedSprites = new Set([...mapUsage.keys(), ...luaSprite.keys()]);
  const possibleUnused = nonemptySprites.filter(sprite => !usedSprites.has(sprite));
  const possibleUnusedSound: string[] = [];
  for (const slot of library.songs.keys()) if (!literalMusic.has(Number(slot))) possibleUnusedSound.push(`music:${slot}`);
  for (const slot of library.sfx.keys()) if (!literalSfx.has(Number(slot))) possibleUnusedSound.push(`sfx:${slot}`);
  for (const part of ['patterns', 'instruments', 'samples'] as const) {
    for (const id of library[part].keys()) if (!needed.has(part + ':' + id)) possibleUnusedSound.push(part + ':' + id);
  }
  const functions = [...declarations].filter(([name]) => identifiers.get(name) === 1).map(([, where]) => where);
  const sheets = game.sheets.map(sheet => {
    let used = 0, lastRow = 0;
    for (let index = 0; index < sheet.count; index++) {
      const sprite = sheet.base + index;
      if (!sheet.isEmpty(sprite) || sheet.getFlag(sprite) || usedSprites.has(sprite)) {
        used++;
        lastRow = Math.floor(index / sheet.cols) + 1;
      }
    }
    return { id: sheet.id, name: sheet.name, used, cells: sheet.count, occupancyPercent: Math.round(100 * used / sheet.count),
      trailingEmptyRows: Math.max(0, sheet.rows - Math.max(1, lastRow)) };
  });
  const sparse = sheets.filter(sheet => sheet.trailingEmptyRows >= 4 && sheet.occupancyPercent < 50);
  const suggestions: string[] = [];
  if (missingReferenceCount) suggestions.push('Check the missing asset numbers at the listed Lua lines before renumbering sheets or sound slots.');
  if (duplicateNonempty.length) suggestions.push('Compare duplicate cells with compare_sprites. Check flags, animation order and map references before merging.');
  if (sparse.length) suggestions.push('Inspect trailing empty rows. Resizing can renumber later sheets and break computed references.');
  if (functions.length) suggestions.push('Check functions with no other identifier references for dynamic calls and external callbacks.');
  if (nestedDrawCount) suggestions.push('Inspect draw calls in nested loops for offscreen work and compare tick times with compare_runs.');
  if (dynamicReferences > 0) warnings.push('Dynamic sprite or sound references may use any asset. Check each candidate before removing it.');
  return {
    bounded: true, uncertain, warnings: bounded(warnings), warningCount: warnings.length,
    suggestions,
    sprites: {
      sheets: bounded(sheets), sparseSheets: bounded(sparse.map(sheet => sheet.id)), sparseSheetCount: sparse.length,
      nonempty: nonemptySprites.length, duplicateNonempty,
      mapUsage: bounded([...mapUsage].map(([sprite, value]) => ({ sprite, count: value.count, maps: bounded([...value.maps]), mapCount: value.maps.size }))),
      luaUsage: bounded([...luaSprite].map(([sprite, value]) => ({ sprite, files: bounded([...value.files]), count: value.count, fileCount: value.files.size }))),
      possibleUnused: bounded(possibleUnused), possibleUnusedCount: possibleUnused.length,
      dynamicReferences: spriteDynamicReferences,
    },
    sound: {
      literalMusic: bounded([...literalMusic]), literalSfx: bounded([...literalSfx]),
      literalMusicCount: literalMusic.size, literalSfxCount: literalSfx.size,
      dependencies: edges, dependencyCount: edgeCount,
      possibleUnused: bounded(possibleUnusedSound), possibleUnusedCount: possibleUnusedSound.length,
      dynamicReferences: soundDynamicReferences,
    },
    code: {
      files: game.files.length, parsed, invalid, literalReferences, examples, exampleCount: literalReferences,
      missingReferences, missingReferenceCount, possibleUnusedFunctions: bounded(functions), possibleUnusedFunctionCount: functions.length,
      nestedDraws, nestedDrawCount,
    },
  };
}
