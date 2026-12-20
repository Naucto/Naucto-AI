import { SCREEN_HEIGHT as height, SCREEN_WIDTH as width } from '@naucto/engine/headless';
import type { HeadlessRun, HeldAction } from '@naucto/engine/runtime';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { Canvas, sideBySide, stacked } from './render.js';
import type { Observation, Scenario } from './scenario.js';
import { withRunSlot } from './runner.js';

export const captureSchema = z.object({
  frames: z.array(z.number().int().min(1).max(3600)).min(1).max(12),
  layout: z.enum(['grid', 'strip']).default('grid'),
  scale: z.number().int().min(1).max(3).default(1),
}).strict();
export type Capture = z.infer<typeof captureSchema>;
export interface Shot { frame: number; pixels: Buffer }
export interface RecordingSink {
  fps: number;
  audio: boolean;
  write(pixels: Buffer): Promise<void>;
  samples(pcm: Buffer): void;
}
interface Chunk {
  pictures: { frame: number; rgba: string }[];
  samples: string[];
  frames: number;
  done: boolean;
}
type ScreenRun = Partial<Observation> & Pick<HeadlessRun, 'frames' | 'error' | 'console'> & { shots: Shot[]; meanTickMs: number };

declare global {
  interface Window {
    startPreview(options: unknown): void;
    advancePreview(end: number): Chunk;
    finishPreview(): Omit<ScreenRun, 'frames' | 'shots'>;
  }
}

export function validateCapture(capture: Capture, frames: number): void {
  if (capture.frames.some((f, index) => f > frames || f <= (capture.frames[index - 1] ?? 0)))
    throw new Error('Capture frames must be increasing, distinct and within the run');
  const columns = capture.layout === 'strip' ? capture.frames.length : Math.ceil(Math.sqrt(capture.frames.length));
  if (columns * (width * capture.scale + 12) + 12 > 4096)
    throw new Error('Capture strip too wide. Use grid or reduce scale.');
}

/** Chromium is only started for visual runs. The page has no host bindings or network. */
export async function captureGame(snapshot: string, options: {
  frames: number; held: HeldAction[]; capture?: Capture; record?: RecordingSink; scenario?: Scenario; profile?: boolean; replay?: boolean;
}): Promise<ScreenRun> {
  const { frames, held, capture, record, scenario, profile, replay } = options;
  if (capture) validateCapture(capture, frames);
  return withRunSlot(async () => {
    const browser = await chromium.launch({
      chromiumSandbox: true, timeout: 10000, env: { PATH: process.env.PATH },
      executablePath: process.env.NAUCTO_CHROMIUM || undefined,
      args: ['--js-flags=--max-old-space-size=192', '--disable-background-networking'],
    }).catch((error: Error) => {
      // Playwright's launch log includes server paths and the full process command.
      if (/executable (doesn't exist|does not exist)|enoent/i.test(error.message))
        throw new Error('Chromium is missing. Run npx playwright-core install --with-deps chromium or set NAUCTO_CHROMIUM.');
      if (/sandbox|namespace|operation not permitted/i.test(error.message))
        throw new Error('Chromium could not start its sandbox. Check the service user, user namespaces and Docker seccomp profile.');
      throw new Error('Chromium failed to start. Check the browser installation and system dependencies.');
    });
    let expired = false;
    const timer = setTimeout(() => { expired = true; void browser.close().catch(() => {}); }, record ? 45000 : 15000);
    try {
      const page = await browser.newPage({ offline: true, serviceWorkers: 'block', acceptDownloads: false });
      await page.route('**/*', route => route.abort());
      await page.addScriptTag({ path: fileURLToPath(import.meta.resolve('@naucto/engine/inspection/browser')) });
      if (scenario || profile) await page.addScriptTag({ path: fileURLToPath(new URL('./probe.js', import.meta.url)) });
      await page.addScriptTag({ path: fileURLToPath(new URL('./preview.js', import.meta.url)) });
      const selected = new Set(capture?.frames);
      await page.evaluate(args => window.startPreview(args), {
        snapshot, held, capture: [...selected], scenario, profile, replay,
        record: record && { fps: record.fps, audio: record.audio },
      });
      const shots: Shot[] = [];
      let completed = 0;
      // At most eight raw frames cross the browser boundary together during recording.
      do {
        const end = record ? Math.min(frames, completed + 8) : frames;
        const chunk = await page.evaluate(limit => window.advancePreview(limit), end);
        completed = chunk.frames;
        // Feed audio first. FFmpeg may be waiting for samples while the video pipe fills.
        for (const sample of chunk.samples) record?.samples(Buffer.from(sample, 'base64'));
        for (const { frame, rgba } of chunk.pictures) {
          const pixels = Buffer.from(rgba, 'base64');
          if (pixels.length !== width * height * 4) throw new Error('Incomplete frame from renderer');
          if (selected.has(frame)) shots.push({ frame, pixels });
          if (record && (frame - 1) % (60 / record.fps) === 0) await record.write(pixels);
        }
        if (chunk.done) break;
      } while (completed < frames);
      const result = await page.evaluate(() => window.finishPreview());
      return { ...result, frames: completed, shots };
    } catch (error) {
      if (expired) throw new Error('The graphical run took too long and was stopped');
      throw error;
    } finally { clearTimeout(timer); await browser.close(); }
  });
}

export function screen(pixels: Buffer, scale = 1): Canvas {
  const image = new Canvas(width * scale, height * scale);
  if (scale === 1) image.data.set(pixels);
  else {
    const src = new Uint32Array(pixels.buffer, pixels.byteOffset, width * height);
    const dst = new Uint32Array(image.data.buffer);
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++)
      dst[y * image.width + x] = src[Math.floor(y / scale) * width + Math.floor(x / scale)]!;
  }
  return image;
}

export function contactSheet(shots: Shot[], capture: Capture): Canvas {
  if (shots.length === 1) return screen(shots[0]!.pixels, capture.scale);
  const columns = capture.layout === 'strip' ? shots.length : Math.ceil(Math.sqrt(shots.length));
  const rows = [];
  for (let i = 0; i < shots.length; i += columns) {
    rows.push(sideBySide(shots.slice(i, i + columns).map(shot => ({
      label: 'frame ' + shot.frame, canvas: screen(shot.pixels, capture.scale),
    }))));
  }
  return stacked(rows);
}
