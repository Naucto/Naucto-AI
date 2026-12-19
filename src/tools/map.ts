import { MAX_MAP_SIZE, MIN_MAP_SIZE, SPRITE_SIZE } from '@naucto/engine/headless';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { draftLevel, platformReachable, reachable } from '../levels.js';
import { spriteNumber } from '../operations.js';
import { gridPicture } from '../render.js';
import { saveSource, sha } from '../session.js';
import { mapGrid } from '../sprites.js';
import { detail, mapOf, READ, type Register, text, UNTRUSTED, withPicture } from './shared.js';

const at = z.number().int().min(0);
const size = z.number().int().min(MIN_MAP_SIZE).max(MAX_MAP_SIZE);
const mapName = z.string().min(1).max(24);

export const mapTools: Register = (server, session) => {
  server.registerTool('read_map_region', {
    description: `Sprite numbers of a map region, row-major (0 = empty), with its fingerprint. Summary counts placed tiles. At most 128×64. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), mapId: z.string(), x: at, y: at, width: z.number().int().min(1).max(128), height: z.number().int().min(1).max(64), detail },
    annotations: READ,
  }, async ({ source, mapId, x, y, width, height, detail }) => session.read(source, game => {
    const map = mapOf(game, mapId);
    if (x + width > map.width || y + height > map.height) throw new Error('Region outside the map');
    const tiles = Array.from({ length: width * height }, (_, i) => map.getTile(x + (i % width), y + Math.floor(i / width)));
    const data = detail === 'summary' ? { placedTiles: tiles.filter(Boolean).length } : { tiles };
    return text({ mapId, x, y, width, height, ...data, contentHash: sha(new Uint8Array(Uint16Array.from(tiles).buffer)) });
  }));

  server.registerTool('render_map', {
    description: 'Picture of a map or a region of it, drawn with the sheets its sprite numbers point at; empty cells as a checkerboard, rulers in tile coordinates. `flag` (0 to 7) colours over the cells whose sprite carries that flag and counts them: check what is solid, deadly or climbable before playing it.',
    inputSchema: { mapId: z.string(), x: at.default(0), y: at.default(0), width: z.number().int().min(1).max(128).optional(), height: z.number().int().min(1).max(64).optional(), scale: z.number().int().min(1).max(8).default(2), flag: z.number().int().min(0).max(7).optional() },
    annotations: READ,
  }, async ({ mapId, x, y, width, height, scale, flag }) => session.read('draft', game => {
    const map = mapOf(game, mapId);
    const w = Math.min(width ?? map.width - x, map.width - x), h = Math.min(height ?? map.height - y, map.height - y);
    const flagged: [number, number][] = [];
    if (flag !== undefined) for (let row = 0; row < h; row++) for (let col = 0; col < w; col++) {
      // An empty cell is sprite 0, whose flags are no tile's.
      const sprite = map.getTile(x + col, y + row);
      if (sprite && game.flagBitOf(sprite, flag)) flagged.push([col, row]);
    }
    const marks = flag === undefined ? undefined : { cells: flagged, legend: `flag ${flag}: ${flagged.length} of ${w * h} cells` };
    return withPicture(
      gridPicture(mapGrid(game, map, x, y, w, h), game.palette, { scale, cell: SPRITE_SIZE, unit: SPRITE_SIZE, origin: [x * SPRITE_SIZE, y * SPRITE_SIZE], label: `${map.name} tiles (${x},${y}) ${w}x${h}`, marks }),
      { mapId, x, y, width: w, height: h, ...(flag === undefined ? {} : { flag, flagged: flagged.length }) },
    );
  }));

  server.registerTool('write_tiles', {
    description: 'Write sprite numbers directly to a map of the AI draft (0 empties a cell).',
    inputSchema: { mapId: z.string(), changes: z.array(z.object({ x: at, y: at, sprite: spriteNumber })).min(1).max(65536) },
  }, async ({ mapId, changes }) => text(await session.edit(game => {
    const map = mapOf(game, mapId);
    for (const change of changes) {
      if (change.x >= map.width || change.y >= map.height) throw new Error('Tile outside map');
      map.setTile(change.x, change.y, change.sprite);
    }
  })));

  server.registerTool('create_map', {
    description: 'Add a map to the AI draft, after the ones there are (the code names it by that place, counted from 1). `sprites` fills it row by row, 0 for an empty cell.',
    inputSchema: { name: mapName, width: size, height: size, sprites: z.array(spriteNumber).max(MAX_MAP_SIZE * MAX_MAP_SIZE).default([]) },
  }, async ({ name, width, height, sprites }) => {
    const mapId = randomUUID();
    if (sprites.length && sprites.length !== width * height) throw new Error(`sprites must hold ${width * height} cells`);
    return text(await session.edit(game => {
      game.addMap(name, width, height, mapId);
      const map = mapOf(game, mapId);
      sprites.forEach((sprite, i) => { if (sprite) map.setTile(i % width, Math.floor(i / width), sprite); });
      return { mapId, luaIndex: game.maps.length };
    }));
  });

  server.registerTool('update_map', {
    description: 'Rename or resize a map of the AI draft. Tiles keep their place; those past a smaller size are cut off.',
    inputSchema: { mapId: z.string(), name: mapName.optional(), width: size.optional(), height: size.optional() },
  }, async ({ mapId, name, width, height }) => text(await session.edit(game => {
    const map = mapOf(game, mapId);
    if (width !== undefined || height !== undefined) game.resizeMap(mapId, width ?? map.width, height ?? map.height);
    if (name !== undefined) game.describeMap(mapId, name, map.colour);
  })));

  server.registerTool('remove_map', {
    description: 'Remove a map from the AI draft. The maps after it move one place down, which the code names them by: check it.',
    inputSchema: { mapId: z.string() },
  }, async ({ mapId }) => text(await session.edit(game => {
    mapOf(game, mapId);
    if (game.maps.length === 1) throw new Error('A game keeps at least one map');
    game.removeMap(mapId);
  })));

  server.registerTool('draft_level', {
    description: 'Seeded maze or platformer layout. Summary shows the layout without the role grid. Give a target to preview replacing a map region with chosen sprites (floor and empty default to 0) and get a patchId for save_project. Writes nothing.',
    inputSchema: {
      width: z.number().int().min(8).max(128), height: z.number().int().min(8).max(64), seed: z.number().int(), profile: z.enum(['top-down', 'platformer']), detail,
      target: z.object({ mapId: z.string().min(1).max(100), x: at.default(0), y: at.default(0), solid: spriteNumber, floor: spriteNumber.default(0), empty: spriteNumber.default(0) }).strict().optional(),
    },
    annotations: READ,
  }, async ({ width, height, seed, profile, detail, target }) => {
    const level = draftLevel(width, height, seed, profile);
    if (!target && detail === 'normal') return text(level);
    const cells = level.roles.flat();
    const picture = gridPicture({ width, height, pixels: cells.map(role => role === 'solid' ? 1 : 2) },
      ['#000000', '#183450', '#ebf5f2'], { scale: 5, cell: 0, label: 'Layout - dark cells are solid' });
    const layout = { width, height, seed, profile, solidTiles: cells.filter(role => role === 'solid').length,
      ...(detail === 'normal' ? { roles: level.roles } : {}) };
    if (!target) return withPicture(picture, layout);
    return session.read('draft', (game, { revision }) => {
      const map = mapOf(game, target.mapId);
      if (target.x + width > map.width || target.y + height > map.height) throw new Error('Region outside the map');
      const changes = cells.flatMap((role, i) => {
        const x = target.x + i % width, y = target.y + Math.floor(i / width);
        const before = map.getTile(x, y), sprite = target[role];
        return before === sprite ? [] : [{ x, y, before, sprite }];
      });
      const patchId = changes.length ? session.storePatch(revision, { kind: 'tiles', mapId: map.id, changes }) : null;
      return withPicture(picture, { ...layout, target, revision, changedTiles: changes.length, patchId });
    });
  });

  server.registerTool('validate_top_down_path', {
    description: 'Four-neighbour connectivity on explicitly declared walkable cells. Not a claim about arbitrary game code.',
    inputSchema: { grid: z.array(z.array(z.boolean()).max(256)).max(256), start: z.tuple([at, at]), end: z.tuple([at, at]) },
    annotations: READ,
  }, async ({ grid, start, end }) => text({ reachable: reachable(grid, start, end), profile: 'top-down-four-neighbour' }));

  server.registerTool('validate_platformer', {
    description: 'Bounded reachability search for the reference platformer profile (tiles, seconds). Approximate: a failure may be inconclusive and a success is not proof for arbitrary Lua. Playtest.',
    inputSchema: {
      solid: z.array(z.array(z.boolean()).min(1).max(128)).min(1).max(64),
      start: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
      goal: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
      profile: z.object({ speed: z.number().positive().max(20), jump: z.number().positive().max(30), gravity: z.number().min(1).max(100), width: z.number().positive().max(1), height: z.number().positive().max(2) }),
    },
    annotations: READ,
  }, async ({ solid, start, goal, profile }) => text(platformReachable(solid, start, goal, profile)));
};
