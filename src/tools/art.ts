import { clampSheetSize, type EditableGame, MAX_SHEET_SIZE, MIN_SHEET_SIZE, PALETTE_SIZE, SIZE_STEP } from '@naucto/engine/headless';
import { animateCells } from '../recording.js';
import { previewLink } from '../media.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { colour, spriteNumber } from '../operations.js';
import { type Canvas, fitScale, gridPicture, MAX_SIDE, sideBySide, stacked, tiled } from '../render.js';
import { saveSource, sha } from '../session.js';
import { gridOfRows, paint, pixelOperation, rowsSchema, sheetGrid, spriteStats, toRows, transform, transformSchema } from '../sprites.js';
import { detail, READ, type Register, sheetOf, text, UNTRUSTED, withPicture } from './shared.js';

const at = z.number().int().min(0);
const region = { x: at, y: at, width: z.number().int().min(1).max(64), height: z.number().int().min(1).max(64) };
const sourceSchema = z.union([z.object({ sheetId: z.string(), ...region }).strict(), z.object({ rows: rowsSchema }).strict()]);
const spriteOf = (source: z.infer<typeof sourceSchema>, game: EditableGame) => 'rows' in source ? gridOfRows(source.rows) : sheetGrid(sheetOf(game, source.sheetId), source.x, source.y, source.width, source.height);
const side = z.number().int().min(MIN_SHEET_SIZE).max(MAX_SHEET_SIZE).multipleOf(SIZE_STEP);
const sheetName = z.string().min(1).max(24);
const flagBits = z.array(z.number().int().min(0).max(7)).max(8);
const bitsOf = (flags: number): number[] => [...Array(8).keys()].filter(bit => flags & (1 << bit));
const shift = z.number().int().min(-128).max(128).default(0);
const animationFrame = z.object({ x: at, y: at, dx: shift, dy: shift, duration: z.number().int().min(1).max(3600).default(1) }).strict();

function animationPicture(frames: { grid: ReturnType<typeof sheetGrid>; x: number; y: number; duration: number }[], palette: string[], wanted: number): { picture: Canvas; scale: number } {
  const columns = Math.min(4, frames.length);
  const rows = Math.ceil(frames.length / columns);
  let scale = fitScale(frames[0]!.grid.width * columns + 64, frames[0]!.grid.height * rows + 64, wanted);
  const make = () => {
    const lines: Canvas[] = [];
    for (let row = 0; row < rows; row++) {
      const panels = frames.slice(row * columns, (row + 1) * columns).map((frame, i) => ({
        label: `#${row * columns + i + 1} ${frame.duration}f`,
        canvas: gridPicture(frame.grid, palette, { scale, origin: [frame.x, frame.y], label: `(${frame.x},${frame.y})` }),
      }));
      lines.push(sideBySide(panels));
    }
    return stacked(lines);
  };
  let picture = make();
  while ((picture.width > MAX_SIDE || picture.height > MAX_SIDE) && scale > 1) { scale--; picture = make(); }
  return { picture, scale };
}

export const artTools: Register = (server, session) => {
  const patch = (revision: number, operation: ReturnType<typeof pixelOperation>['operation']) => ({
    revision, changedPixels: operation?.changes.length ?? 0,
    patchId: operation ? session.storePatch(revision, operation) : null,
  });

  server.registerTool('read_sheet_region', {
    description: `Palette indices of a sheet region in pixels, up to 64×64, with its fingerprint. Summary replaces indices with a picture and stats. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), sheetId: z.string(), ...region, detail }, annotations: READ,
  }, async ({ source, sheetId, x, y, width, height, detail: level }) => session.read(source, game => {
    const grid = sheetGrid(sheetOf(game, sheetId), x, y, width, height);
    const contentHash = sha(Uint8Array.from(grid.pixels));
    if (level === 'summary') return withPicture(gridPicture(grid, game.palette, { origin: [x, y] }),
      { sheetId, x, y, width, height, contentHash, stats: spriteStats(grid) });
    return text({ sheetId, x, y, width, height, pixels: grid.pixels, contentHash });
  }));

  server.registerTool('render_sheet', {
    description: 'Render a sheet region with rulers in pixels. Give frames with width and height for a numbered animation sheet. Set animated=true for a looping transparent GIF with dx/dy offsets in pixels. Durations are in 60 Hz ticks.',
    inputSchema: { sheetId: z.string(), x: at.default(0), y: at.default(0), width: z.number().int().min(1).max(256).optional(), height: z.number().int().min(1).max(256).optional(), scale: z.number().int().min(1).max(16).default(4), frames: z.array(animationFrame).min(1).max(16).optional(), animated: z.boolean().default(false) },
    annotations: READ,
  }, async ({ sheetId, x, y, width, height, scale, frames, animated }) => session.read('draft', async (game, save) => {
    if (animated && !frames) throw new Error('Select frames for the animated preview');
    const sheet = sheetOf(game, sheetId);
    if (frames && (!width || !height)) throw new Error('Animation frames need a common width and height');
    const first = frames?.[0];
    const originX = first?.x ?? x, originY = first?.y ?? y;
    if (originX >= sheet.width || originY >= sheet.height) throw new Error('Region outside the sheet');
    const w = frames ? width! : Math.min(width ?? sheet.width, sheet.width - originX);
    const h = frames ? height! : Math.min(height ?? sheet.height, sheet.height - originY);
    if (frames) {
      const rendered = frames.map(frame => ({ ...frame, grid: sheetGrid(sheet, frame.x, frame.y, w, h) }));
      const contact = animationPicture(rendered, game.palette, scale);
      const animation = animated ? await animateCells(rendered, game.palette, scale) : undefined;
      const answer = withPicture(contact.picture, {
        sheetId, width: w, height: h,
        frames: frames.map((frame, index) => ({ index: index + 1, ...frame })),
        totalDuration: frames.reduce((total, frame) => total + frame.duration, 0), scale: contact.scale,
        animation: animation && { width: animation.width, height: animation.height, scale: animation.scale },
      });
      return animation ? { content: [...answer.content, previewLink(session, save.revision, 'gif', animation.bytes)] } : answer;
    }
    return withPicture(gridPicture(sheetGrid(sheet, x, y, w, h), game.palette, { scale, origin: [x, y], label: `${sheet.name} (${x},${y}) ${w}x${h}` }), { sheetId, x, y, width: w, height: h, firstSprite: sheet.base, spritesPerRow: sheet.cols });
  }));

  server.registerTool('read_sprite', {
    description: 'A sheet region as rows of characters, one per pixel: 0-f palette index, "." transparent (index 0). The form draw_sprite takes. With a picture.',
    inputSchema: { sheetId: z.string(), ...region, detail }, annotations: READ,
  }, async ({ sheetId, x, y, width, height, detail: level }) => session.read('draft', game => {
    const grid = sheetGrid(sheetOf(game, sheetId), x, y, width, height);
    return withPicture(gridPicture(grid, game.palette, { origin: [x, y] }), level === 'summary'
      ? { sheetId, x, y, width, height, stats: spriteStats(grid) }
      : { sheetId, x, y, rows: toRows(grid), palette: game.palette });
  }));

  server.registerTool('draw_sprite', {
    description: 'Preview pixel rows (0-f palette, "." transparent, "_" keep). On a sheet (sheetId, x, y) get before/after pictures and a pixels operation. Summary gives a patchId for save_project({revision, patches:[patchId]}). Without a sheet, draw over base rows or a blank canvas. Writes nothing.',
    inputSchema: { rows: rowsSchema, sheetId: z.string().optional(), x: at.default(0), y: at.default(0), base: rowsSchema.optional(), at: z.tuple([at, at]).default([0, 0]), detail },
    annotations: READ,
  }, async ({ rows, sheetId, x, y, base, at: [ox, oy], detail: level }) => session.read('draft', (game, save) => {
    if (sheetId) {
      const sheet = sheetOf(game, sheetId);
      const drawing = gridOfRows(rows);
      const result = pixelOperation(sheet, x, y, paint(sheetGrid(sheet, x, y, drawing.width, drawing.height), rows));
      const picture = sideBySide([{ label: 'before', canvas: gridPicture(result.before, game.palette, { origin: [x, y] }) }, { label: 'after', canvas: gridPicture(result.after, game.palette, { origin: [x, y] }) }]);
      if (level === 'summary') return withPicture(picture, {
        sheetId, x, y, width: drawing.width, height: drawing.height, ...patch(save.revision, result.operation),
      });
      return withPicture(picture, { operation: result.operation, rows: toRows(result.after), notice: result.operation ? 'Save the operation to your AI draft with save_project.' : 'Nothing changed.' });
    }
    const width = Math.max(rows[0]!.length + ox, base?.[0]?.length ?? 0), height = Math.max(rows.length + oy, base?.length ?? 0);
    const canvas = base ? gridOfRows(base) : { width, height, pixels: new Array<number>(width * height).fill(0) };
    const after = paint(canvas, rows, ox, oy);
    return withPicture(gridPicture(after, game.palette), level === 'summary'
      ? { width: after.width, height: after.height, stats: spriteStats(after), notice: 'Choose a sheet to preview a patch.' }
      : { rows: toRows(after), stats: spriteStats(after) });
  }));

  server.registerTool('transform_sprite', {
    description: 'Preview steps in order on a sheet region or rows. Flip, rotate (clockwise quarter turns), shift (wraps by default), outline, recolor or mirror. Same-size sheet results include a pixels operation, or a patchId for save_project in summary mode. Writes nothing.',
    inputSchema: { source: sourceSchema, steps: z.array(transformSchema).min(1).max(16), detail }, annotations: READ,
  }, async ({ source, steps, detail: level }) => session.read('draft', (game, save) => {
    const before = spriteOf(source, game);
    const after = steps.reduce(transform, before);
    const fits = after.width === before.width && after.height === before.height;
    const operation = 'sheetId' in source && fits
      ? pixelOperation(sheetOf(game, source.sheetId), source.x, source.y, after).operation : null;
    const picture = sideBySide([{ label: 'before', canvas: gridPicture(before, game.palette) }, { label: 'after', canvas: gridPicture(after, game.palette) }]);
    if (level === 'normal') return withPicture(picture, { rows: toRows(after), operation });
    if ('sheetId' in source && fits) return withPicture(picture, { ...source, ...patch(save.revision, operation) });
    return withPicture(picture, {
      width: after.width, height: after.height, stats: spriteStats(after),
      notice: 'rows' in source ? 'Choose a sheet to preview a patch.' : 'The result has different dimensions. Choose a matching region to save it.',
    });
  }));

  server.registerTool('compare_sprites', {
    description: 'Up to four sprites side by side at the same scale (your draft rows or a sheet region), each also tiled 3×3 when `tiled` (seams show for tiles), with plain numbers: colours used, coverage, symmetry, stray pixels, and pixels shared with the first. Judge by the picture: read the silhouette at 1× too.',
    inputSchema: { candidates: z.array(z.object({ label: z.string().max(40), source: sourceSchema })).min(1).max(4), tiled: z.boolean().default(false), scale: z.number().int().min(1).max(16).default(8), detail },
    annotations: READ,
  }, async ({ candidates, tiled: tile, scale, detail: level }) => session.read('draft', game => {
    const grids = candidates.map(candidate => spriteOf(candidate.source, game));
    const row = (view: (i: number) => Canvas) => sideBySide(candidates.map((candidate, i) => ({ label: candidate.label, canvas: view(i) })));
    const panels = [row(i => gridPicture(grids[i]!, game.palette, { scale })), row(i => gridPicture(grids[i]!, game.palette, { scale: 1, cell: 0 }))];
    if (tile) panels.push(row(i => gridPicture(tiled(grids[i]!), game.palette, { scale: Math.max(1, scale >> 1), cell: grids[i]!.width })));
    return withPicture(stacked(panels), candidates.map((candidate, i) => ({
      label: candidate.label, ...(level === 'normal' ? { rows: toRows(grids[i]!) } : {}), ...spriteStats(grids[i]!, grids[0]),
    })));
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
