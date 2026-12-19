import type { EditableGame } from '@naucto/engine/headless';
import { z } from 'zod';
import { mapOf, sheetOf } from './tools/shared.js';

const id = z.string().min(1).max(100);
const cell = z.number().int().nonnegative();
export const colour = z.number().int().min(0).max(15);
export const spriteNumber = z.number().int().min(0).max(65535);
/** The one size limit on code: a file is at most 1 MiB, counted in bytes. */
export const codeText = z.string().refine(value => Buffer.byteLength(value) <= 1024 * 1024, 'A code file cannot be larger than 1 MiB');

export const operationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('code'), fileId: id, before: codeText, after: codeText }).strict(),
  z.object({ kind: z.literal('pixels'), sheetId: id, changes: z.array(z.object({ x: cell, y: cell, before: colour, after: colour }).strict()).min(1) }).strict(),
  z.object({ kind: z.literal('tiles'), mapId: id, changes: z.array(z.object({ x: cell, y: cell, before: spriteNumber, sprite: spriteNumber }).strict()).min(1) }).strict(),
]);
export type Operation = z.infer<typeof operationSchema>;

export const saveProjectSchema = z.object({
  revision: z.number().int().positive(),
  snapshot: z.string().max(22369624).optional(),
  operations: z.array(operationSchema).min(1).max(10000).optional(),
  patches: z.array(z.string().min(1).max(64)).min(1).max(32).optional(),
}).strict();

/**
 * Applies a batch of edits that each name what they expect to find, and refuses it whole on the
 * first that does not match, so a stale plan never half-lands.
 */
export function applyOperations(game: EditableGame, operations: readonly Operation[], fileOf: (game: EditableGame, id: string) => { text: { toString(): string } }): void {
  const touched = new Set<string>();
  const touch = (key: string): void => {
    if (touched.has(key)) throw new Error(`Two operations touch ${key}`);
    touched.add(key);
  };
  for (const op of operations) {
    switch (op.kind) {
      case 'code':
        touch(`code:${op.fileId}`);
        if (fileOf(game, op.fileId).text.toString() !== op.before) throw new Error(`Code of ${op.fileId} changed: read it again`);
        game.setFileText(op.fileId, op.after);
        break;
      case 'pixels': {
        const sheet = sheetOf(game, op.sheetId);
        for (const { x, y, before, after } of op.changes) {
          touch(`pixel:${op.sheetId}:${x},${y}`);
          if (x >= sheet.width || y >= sheet.height) throw new Error(`Pixel ${x},${y} is outside ${op.sheetId}`);
          if (sheet.getPixel(x, y) !== before) throw new Error(`Pixel ${x},${y} of ${op.sheetId} changed: read it again`);
          sheet.setPixel(x, y, after);
        }
        break;
      }
      case 'tiles': {
        const map = mapOf(game, op.mapId);
        for (const { x, y, before, sprite } of op.changes) {
          touch(`tile:${op.mapId}:${x},${y}`);
          if (x >= map.width || y >= map.height) throw new Error(`Tile ${x},${y} is outside ${op.mapId}`);
          if (map.getTile(x, y) !== before) throw new Error(`Tile ${x},${y} of ${op.mapId} changed: read it again`);
          map.setTile(x, y, sprite);
        }
        break;
      }
    }
  }
}
