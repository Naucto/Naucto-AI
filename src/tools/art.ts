import { clampSheetSize, type EditableGame, MAX_SHEET_SIZE, MIN_SHEET_SIZE, PALETTE_SIZE, SIZE_STEP } from '@naucto/engine/headless';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { colour, spriteNumber } from '../operations.js';
import { type Canvas, gridPicture, sideBySide, stacked, tiled } from '../render.js';
import { saveSource, sha } from '../session.js';
import { gridOfRows, paint, pixelOperation, rowsSchema, sheetGrid, spriteStats, toRows, transform, transformSchema } from '../sprites.js';
import { READ, type Register, sheetOf, text, UNTRUSTED, withPicture } from './shared.js';

const at = z.number().int().min(0);
const region = { x: at, y: at, width: z.number().int().min(1).max(64), height: z.number().int().min(1).max(64) };
const sourceSchema = z.union([z.object({ sheetId: z.string(), ...region }).strict(), z.object({ rows: rowsSchema }).strict()]);
const spriteOf = (source: z.infer<typeof sourceSchema>, game: EditableGame) => 'rows' in source ? gridOfRows(source.rows) : sheetGrid(sheetOf(game, source.sheetId), source.x, source.y, source.width, source.height);
const side = z.number().int().min(MIN_SHEET_SIZE).max(MAX_SHEET_SIZE).multipleOf(SIZE_STEP);
const sheetName = z.string().min(1).max(24);
const flagBits = z.array(z.number().int().min(0).max(7)).max(8);
const bitsOf = (flags: number): number[] => [...Array(8).keys()].filter(bit => flags & (1 << bit));

export const artTools: Register = (server, session) => {
  server.registerTool('read_sheet_region', {
    description: `Palette indices of a sheet region, row-major, with its SHA-256 fingerprint. Pixels, not sprite cells; at most 64×64. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), sheetId: z.string(), ...region }, annotations: READ,
  }, async ({ source, sheetId, x, y, width, height }) => session.read(source, game => {
    const { pixels } = sheetGrid(sheetOf(game, sheetId), x, y, width, height);
    return text({ sheetId, x, y, width, height, pixels, contentHash: sha(Uint8Array.from(pixels)) });
  }));

  server.registerTool('render_sheet', {
    description: 'Picture of a sprite sheet or part of it: enlarged, transparent pixels as a checkerboard, lines between 8×8 sprites, rulers in pixel coordinates. Sprite n sits at x = ((n - firstSprite) mod (width/8))·8, y = floor((n - firstSprite) / (width/8))·8.',
    inputSchema: { sheetId: z.string(), x: at.default(0), y: at.default(0), width: z.number().int().min(1).max(256).optional(), height: z.number().int().min(1).max(256).optional(), scale: z.number().int().min(1).max(16).default(4) },
    annotations: READ,
  }, async ({ sheetId, x, y, width, height, scale }) => session.read('draft', game => {
    const sheet = sheetOf(game, sheetId);
    const w = Math.min(width ?? sheet.width - x, sheet.width - x), h = Math.min(height ?? sheet.height - y, sheet.height - y);
    return withPicture(gridPicture(sheetGrid(sheet, x, y, w, h), game.palette, { scale, origin: [x, y], label: `${sheet.name} (${x},${y}) ${w}x${h}` }), { sheetId, x, y, width: w, height: h, firstSprite: sheet.base, spritesPerRow: sheet.cols });
  }));

  server.registerTool('read_sprite', {
    description: 'A sheet region as rows of characters, one per pixel: 0-f palette index, "." transparent (index 0). The form draw_sprite takes. With a picture.',
    inputSchema: { sheetId: z.string(), ...region }, annotations: READ,
  }, async ({ sheetId, x, y, width, height }) => session.read('draft', game => {
    const grid = sheetGrid(sheetOf(game, sheetId), x, y, width, height);
    return withPicture(gridPicture(grid, game.palette, { origin: [x, y] }), { sheetId, x, y, rows: toRows(grid), palette: game.palette });
  }));

  server.registerTool('draw_sprite', {
    description: 'Draw pixels as rows of characters: 0-f palette index, "." transparent, "_" keep the pixel underneath. On a sheet (sheetId, x, y) it returns before/after pictures and a pixels operation for save_project. Without a sheet it draws over `base` rows (or an empty canvas) and returns the new rows, a draft for compare_sprites. Writes nothing.',
    inputSchema: { rows: rowsSchema, sheetId: z.string().optional(), x: at.default(0), y: at.default(0), base: rowsSchema.optional(), at: z.tuple([at, at]).default([0, 0]) },
    annotations: READ,
  }, async ({ rows, sheetId, x, y, base, at: [ox, oy] }) => session.read('draft', game => {
    if (sheetId) {
      const sheet = sheetOf(game, sheetId);
      const drawing = gridOfRows(rows);
      const result = pixelOperation(sheet, x, y, paint(sheetGrid(sheet, x, y, drawing.width, drawing.height), rows));
      const picture = sideBySide([{ label: 'before', canvas: gridPicture(result.before, game.palette, { origin: [x, y] }) }, { label: 'after', canvas: gridPicture(result.after, game.palette, { origin: [x, y] }) }]);
      return withPicture(picture, { operation: result.operation, rows: toRows(result.after), notice: result.operation ? 'Save the operation to your AI draft with save_project.' : 'Nothing changed.' });
    }
    const width = Math.max(rows[0]!.length + ox, base?.[0]?.length ?? 0), height = Math.max(rows.length + oy, base?.length ?? 0);
    const canvas = base ? gridOfRows(base) : { width, height, pixels: new Array<number>(width * height).fill(0) };
    const after = paint(canvas, rows, ox, oy);
    return withPicture(gridPicture(after, game.palette), { rows: toRows(after), stats: spriteStats(after) });
  }));

  server.registerTool('transform_sprite', {
    description: 'Apply steps in order to a sprite (sheet region or rows): flip, rotate (clockwise quarter turns), shift (wrapping by default), outline (fills transparent pixels touching the shape), recolor (index to index), mirror (copy one half onto the other). From a sheet, a same-size result also comes as a pixels operation. Writes nothing.',
    inputSchema: { source: sourceSchema, steps: z.array(transformSchema).min(1).max(16) }, annotations: READ,
  }, async ({ source, steps }) => session.read('draft', game => {
    const before = spriteOf(source, game);
    const after = steps.reduce(transform, before);
    const operation = 'sheetId' in source && after.width === before.width && after.height === before.height
      ? pixelOperation(sheetOf(game, source.sheetId), source.x, source.y, after).operation : null;
    return withPicture(sideBySide([{ label: 'before', canvas: gridPicture(before, game.palette) }, { label: 'after', canvas: gridPicture(after, game.palette) }]), { rows: toRows(after), operation });
  }));

  server.registerTool('compare_sprites', {
    description: 'Up to four sprites side by side at the same scale (your draft rows or a sheet region), each also tiled 3×3 when `tiled` (seams show for tiles), with plain numbers: colours used, coverage, symmetry, stray pixels, and pixels shared with the first. Judge by the picture: read the silhouette at 1× too.',
    inputSchema: { candidates: z.array(z.object({ label: z.string().max(40), source: sourceSchema })).min(1).max(4), tiled: z.boolean().default(false), scale: z.number().int().min(1).max(16).default(8) },
    annotations: READ,
  }, async ({ candidates, tiled: tile, scale }) => session.read('draft', game => {
    const grids = candidates.map(candidate => spriteOf(candidate.source, game));
    const row = (view: (i: number) => Canvas) => sideBySide(candidates.map((candidate, i) => ({ label: candidate.label, canvas: view(i) })));
    const panels = [row(i => gridPicture(grids[i]!, game.palette, { scale })), row(i => gridPicture(grids[i]!, game.palette, { scale: 1, cell: 0 }))];
    if (tile) panels.push(row(i => gridPicture(tiled(grids[i]!), game.palette, { scale: Math.max(1, scale >> 1), cell: grids[i]!.width })));
    return withPicture(stacked(panels), candidates.map((candidate, i) => ({ label: candidate.label, rows: toRows(grids[i]!), ...spriteStats(grids[i]!, grids[0]) })));
  }));

  server.registerTool('write_pixels', {
    description: 'Write palette indices directly to a sheet of the AI draft. For drawings, save the pixels operation returned by draw_sprite instead.',
    inputSchema: { sheetId: z.string(), changes: z.array(z.object({ x: at, y: at, colour })).min(1).max(65536) },
  }, async ({ sheetId, changes }) => text(await session.edit(game => {
    const sheet = sheetOf(game, sheetId);
    for (const change of changes) {
      if (change.x >= sheet.width || change.y >= sheet.height) throw new Error('Pixel outside sheet');
      sheet.setPixel(change.x, change.y, change.colour);
    }
  })));

  server.registerTool('read_flags', {
    description: `The flag bits (0-7) of every sprite that has any, as the ART tab sets them and the code reads them (solid ground, hazards: what each bit means is the game's own choice). ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), sheetId: z.string().optional() }, annotations: READ,
  }, async ({ source, sheetId }) => session.read(source, game => text({
    sprites: (sheetId ? [sheetOf(game, sheetId)] : game.sheets).flatMap(sheet => Array.from({ length: sheet.count }, (_, i) => sheet.base + i).flatMap(sprite => {
      const flags = sheet.getFlag(sprite);
      return flags ? [{ sprite, bits: bitsOf(flags) }] : [];
    })),
  })));

  server.registerTool('write_flags', {
    description: 'Set the flag bits of sprites in the AI draft: `bits` is everything the sprite has after, [] for none.',
    inputSchema: { changes: z.array(z.object({ sprite: spriteNumber, bits: flagBits }).strict()).min(1).max(4096) },
  }, async ({ changes }) => text(await session.edit(game => {
    for (const { sprite, bits } of changes) {
      const sheet = game.sheetOf(sprite);
      if (!sheet) throw new Error(`No sprite ${sprite}`);
      sheet.setFlag(sprite, bits.reduce((all, bit) => all | (1 << bit), 0));
    }
  })));

  server.registerTool('write_palette', {
    description: `Change colours of the game's palette (${PALETTE_SIZE}, index 0 is the one drawn transparent) in the AI draft. Everything drawn with an index changes with it.`,
    inputSchema: { colours: z.array(z.object({ index: z.number().int().min(0).max(PALETTE_SIZE - 1), hex: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).strict()).min(1).max(PALETTE_SIZE) },
  }, async ({ colours }) => text(await session.edit(game => {
    for (const { index, hex } of colours) game.setPaletteColour(index, hex);
    return { palette: game.palette };
  })));

  server.registerTool('create_sheet', {
    description: `Add a sprite sheet after the ones there are, its sprites numbered after theirs. In code, count from gfx.sheet("its name") rather than a number, which moves when a sheet before it does; keep its name unique. Sides are multiples of ${SIZE_STEP}, up to ${MAX_SHEET_SIZE}.`,
    inputSchema: { name: sheetName, width: side.default(128), height: side.default(128) },
  }, async ({ name, width, height }) => {
    const sheetId = randomUUID();
    return text(await session.edit(game => {
      game.addSheet(name, width, height, sheetId);
      return { sheetId, firstSprite: sheetOf(game, sheetId).base };
    }));
  });

  server.registerTool('update_sheet', {
    description: 'Rename or resize a sheet of the AI draft. A resize that would renumber sprites (changing the width, or the height of a sheet that is not the last) is refused, since it rewrites maps and code in a way that cannot be reviewed piece by piece: a person does that in the editor. So is one that would cut drawn sprites off.',
    inputSchema: { sheetId: z.string(), name: sheetName.optional(), width: side.optional(), height: side.optional() },
  }, async ({ sheetId, name, width, height }) => text(await session.edit(game => {
    const sheet = sheetOf(game, sheetId);
    if (width !== undefined || height !== undefined) {
      const [w, h] = [clampSheetSize(width ?? sheet.width), clampSheetSize(height ?? sheet.height)];
      const cost = game.previewResize(sheetId, w, h);
      if (cost.moves) throw new Error(`Resizing ${sheet.name} would renumber ${cost.moves} sprites: ask for it in the editor`);
      if (cost.lost) throw new Error(`Resizing ${sheet.name} would cut off ${cost.lost} drawn sprites: erase them first`);
      game.resizeSheet(sheetId, w, h);
    }
    if (name !== undefined) game.describeSheet(sheetId, name, sheet.colour);
  })));

  server.registerTool('remove_sheet', {
    description: 'Remove the last sheet of the AI draft. An earlier one is refused: every sprite after it would be renumbered.',
    inputSchema: { sheetId: z.string() },
  }, async ({ sheetId }) => text(await session.edit(game => {
    sheetOf(game, sheetId);
    if (game.sheets.length === 1) throw new Error('A game keeps at least one sheet');
    if (game.sheets.at(-1)!.id !== sheetId) throw new Error('Only the last sheet can go without renumbering sprites: ask for it in the editor');
    game.removeSheet(sheetId);
  })));
};
