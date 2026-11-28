import { type EditableGame, AI_KEYS } from '@naucto/engine/headless';
import type { z } from 'zod';

import { type Context, NET_CLIENT_READ, NET_CLIENT_WRITE, type operationSchema, tileNumber } from './native.js';
import { instrumentOf, patternOf, sfxOf, songOf } from './sound.js';

export type Operation = z.infer<typeof operationSchema>;

/**
 * Applies a batch of editor operations to the assistant's working save, through the engine's own
 * mutators. Every operation names what it expects to find (`before`), and the batch is refused
 * whole on the first that does not match, so a stale plan never half-lands. It writes the AI save
 * only: the user's project is changed by a person, in the editor's diff mode.
 */
export function applyOperations(game: EditableGame, doc: { getMap(name: string): Map<string, unknown> & { set(k: string, v: unknown): void; delete(k: string): void } }, context: Context, operations: readonly Operation[]): void {
  const touched = new Set<string>();
  const touch = (key: string): void => {
    if (touched.has(key)) throw new Error(`Two operations touch ${key}`);
    touched.add(key);
  };
  const writes: (() => void)[] = [];
  for (const op of operations) {
    switch (op.kind) {
      case 'code': {
        const file = game.files.find(held => held.id === op.fileId);
        if (!file || file.text.toString() !== op.before) throw new Error(`Code of ${op.fileId} changed: read it again`);
        touch(`code:${op.fileId}`);
        writes.push(() => { file.text.delete(0, file.text.length); file.text.insert(0, op.after); });
        break;
      }
      case 'pixels': {
        const sheet = game.sheets.find(held => held.id === op.sheetId);
        if (!sheet) throw new Error(`No sheet ${op.sheetId}`);
        for (const change of op.changes) {
          if (sheet.getPixel(change.x, change.y) !== change.before) throw new Error(`Pixel ${change.x},${change.y} of ${op.sheetId} changed: read it again`);
          touch(`pixel:${op.sheetId}:${change.x},${change.y}`);
        }
        writes.push(() => { for (const change of op.changes) sheet.setPixel(change.x, change.y, change.after); });
        break;
      }
      case 'tiles': {
        const map = game.maps.find(held => held.id === op.mapId);
        if (!map) throw new Error(`No map ${op.mapId}`);
        const tiles = op.changes.map(change => ({ ...change, to: 'sprite' in change ? change.sprite : tileNumber(context, change.assetId) }));
        for (const change of tiles) {
          if (map.getTile(change.x, change.y) !== change.before) throw new Error(`Tile ${change.x},${change.y} of ${op.mapId} changed: read it again`);
          touch(`tile:${op.mapId}:${change.x},${change.y}`);
        }
        writes.push(() => { for (const change of tiles) map.setTile(change.x, change.y, change.to); });
        break;
      }
      case 'catalog': {
        const key = (op.after ?? op.before)?.id;
        if (!key) throw new Error('A catalog operation names an entry');
        const held = context.catalog[key] ?? null;
        if (JSON.stringify(held) !== JSON.stringify(op.before)) throw new Error(`Catalog entry ${key} changed: read it again`);
        touch(`catalog:${key}`);
        writes.push(() => { if (op.after) doc.getMap(AI_KEYS.catalog).set(key, op.after); else doc.getMap(AI_KEYS.catalog).delete(key); });
        break;
      }
      case 'sound': {
        touch(`${op.category}:${op.slot}`);
        const patterns = new Map(op.patterns.map(raw => { const pattern = patternOf(raw); return [pattern.id, pattern] as const; }));
        writes.push(() => {
          for (const sample of op.samples ?? []) game.samples.set(sample.id, sample.data);
          for (const raw of op.instruments) game.setInstrument(instrumentOf(raw));
          if (op.category === 'SFX') {
            const first = [...patterns.values()][0];
            if (first) game.setSfx(op.slot, sfxOf(first));
            return;
          }
          for (const pattern of patterns.values()) game.setPattern(pattern);
          const song = op.song as { name?: string; sequence?: string[]; loop?: boolean; loopStart?: number } | undefined;
          game.setSong(op.slot, songOf({ name: song?.name ?? '', sequence: song?.sequence ?? [...patterns.keys()], loop: song?.loop ?? false, loopStart: song?.loopStart ?? 0 }, patterns));
        });
        break;
      }
      case 'create_map': {
        if (game.maps.some(held => held.id === op.id)) throw new Error(`Map ${op.id} already exists`);
        touch(`map:${op.id}`);
        const sprites = op.assets.map(asset => (asset === null ? 0 : tileNumber(context, asset)));
        writes.push(() => {
          game.addMap(op.name, op.width, op.height, op.id);
          const map = game.maps.find(held => held.id === op.id);
          sprites.forEach((sprite, i) => { if (sprite) map?.setTile(i % op.width, Math.floor(i / op.width), sprite); });
          doc.getMap(AI_KEYS.levels).set(op.id, { description: op.description, profile: op.profile });
        });
        break;
      }
      case 'resize_map': {
        const map = game.maps.find(held => held.id === op.mapId);
        if (!map || map.width !== op.beforeWidth || map.height !== op.beforeHeight) throw new Error(`Map ${op.mapId} changed size: read it again`);
        touch(`map:${op.mapId}`);
        writes.push(() => game.resizeMap(op.mapId, op.width, op.height));
        break;
      }
      case 'net_permissions': {
        const held = game.netPermissions.get(op.path) ?? null;
        if (op.expect !== undefined && (held?.flags ?? null) !== (op.expect?.flags ?? null)) throw new Error(`The rule of ${op.path} changed: read it again`);
        touch(`net:${op.path}`);
        if (op.remove) {
          writes.push(() => game.removeNetPermissions(op.path));
          break;
        }
        const was = held?.flags ?? NET_CLIENT_READ | NET_CLIENT_WRITE;
        const read = op.clientRead ?? (was & NET_CLIENT_READ) !== 0;
        const write = op.clientWrite ?? (was & NET_CLIENT_WRITE) !== 0;
        writes.push(() => game.setNetPermission(op.path, (read ? NET_CLIENT_READ : 0) | (write ? NET_CLIENT_WRITE : 0)));
        break;
      }
    }
  }
  game.transact(() => { for (const write of writes) write(); });
}
