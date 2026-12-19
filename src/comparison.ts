import { SCREEN_HEIGHT as height, SCREEN_WIDTH as width } from '@naucto/engine/headless';
import { screen, type Shot } from './capture.js';
import { sideBySide, stacked } from './render.js';

/** Compare unscaled framebuffer pixels. Never align a failed run with a different frame. */
export function compareShots(before: Shot[], after: Shot[]) {
  const pictures = [];
  const changes = [], colors = [];
  for (const { frame, pixels } of before) {
    const next = after.find(shot => shot.frame === frame);
    if (!next) continue;
    const diff = Buffer.alloc(pixels.length);
    const a = new Set<number>(), b = new Set<number>();
    let count = 0, left = width, top = height, right = 0, bottom = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const leftPixel = pixels.readUInt32BE(i), rightPixel = next.pixels.readUInt32BE(i);
      a.add(leftPixel >>> 8);
      b.add(rightPixel >>> 8);
      const changed = leftPixel !== rightPixel;
      if (changed) {
        count++;
        const x = i / 4 % width, y = Math.floor(i / 4 / width);
        left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
      }
      diff.writeUInt32BE(changed ? 0xff478aff : 0x10121cff, i);
    }
    const bounds = count ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : null;
    changes.push({ frame, changedPixels: count, percent: Math.round(count * 10000 / (width * height)) / 100, bounds });
    const difference = (first: Set<number>, second: Set<number>) => [...first].filter(c => !second.has(c))
      .map(c => '#' + c.toString(16).padStart(6, '0'));
    const added = difference(b, a), removed = difference(a, b);
    if (added.length || removed.length) colors.push({ frame, added: added.slice(0, 32), removed: removed.slice(0, 32),
      addedCount: added.length, removedCount: removed.length });
    pictures.push(sideBySide([
      { label: 'before ' + frame, canvas: screen(pixels) },
      { label: 'after ' + frame, canvas: screen(next.pixels) },
      { label: 'changed ' + count, canvas: screen(diff) },
    ]));
  }
  return { changes, colors, picture: pictures.length ? stacked(pictures) : null };
}
