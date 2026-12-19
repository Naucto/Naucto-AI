import { spawn, type ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import { SCREEN_HEIGHT, SCREEN_WIDTH } from '@naucto/engine/headless';
import { z } from 'zod';
import { hexColour, type Grid } from './render.js';
import { withRunSlot } from './runner.js';
import { captureGame, type RecordingSink } from './capture.js';

const MAX_FRAMES = 600;
const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 60_000;

export const recordSchema = z.object({
  format: z.enum(['mp4', 'gif']).optional(),
  fps: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(30),
  audio: z.boolean().optional(),
  scale: z.number().int().min(1).max(3).default(1),
}).strict().transform(({ audio, ...record }) => ({ ...record, audio: audio ?? record.format !== 'gif' }))
  .refine(options => options.format !== 'gif' || !options.audio, 'GIF cannot contain audio');

type RecordOptions = z.infer<typeof recordSchema>;
type CaptureOptions = Parameters<typeof captureGame>[1];

interface Encoding { width: number; height: number; fps: number; scale: number; audio: boolean; format?: 'mp4' | 'gif'; ticks?: number[] }
function spawnEncoder(record: Encoding): ChildProcess {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-filter_threads', '2',
    '-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${record.width}x${record.height}`,
    '-framerate', String(record.fps), '-i', 'pipe:0',
  ];
  if (record.audio) args.push('-probesize', '32', '-analyzeduration', '1', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:3');
  const scale = `scale=${record.width * record.scale}:${record.height * record.scale}:flags=neighbor`;
  if (record.format === 'gif') {
    // GIF stores centiseconds. Round cumulative times to avoid drift across short frames.
    let timing = '', last = -1;
    if (record.ticks) {
      let ticks = 0, expression = '0';
      for (const [index, duration] of record.ticks.entries()) {
        const start = Math.round(ticks * 100 / 60);
        ticks += duration;
        last = Math.round(ticks * 100 / 60) - start;
        if (index) expression = `if(eq(N,${index}),${start},${expression})`;
      }
      timing = `setpts='${expression}',`;
    }
    const palette = 'split[a][b];[a]palettegen=reserve_transparent=1:stats_mode=single[p];[b][p]paletteuse=new=1:dither=none';
    args.push('-vf', timing + scale + ',' + palette, '-fps_mode', 'passthrough',
      '-loop', '0', '-final_delay', String(last), '-f', 'gif', 'pipe:1');
  } else args.push(
    '-vf', scale,
    '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-bf', '0', '-pix_fmt', 'yuv420p',
    ...(record.audio ? ['-c:a', 'aac', '-shortest'] : []),
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  );
  return spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe', record.audio ? 'pipe' : 'ignore'], env: { PATH: process.env.PATH } });
}

/** Feed unscaled frames through a bounded pipe. Use a per-frame GIF palette so memory stays bounded. */
async function encode<T extends { error: unknown }>(parsed: Encoding, feed: (sink: RecordingSink) => Promise<T>) {
  const encoder = spawnEncoder(parsed);
  const pcm = encoder.stdio[3] as Writable | null;
  let error: Error | undefined, bytes = 0, diagnostics = '';
  const chunks: Buffer[] = [];
  const fail = (reason: Error) => {
    error ??= reason;
    if (!encoder.killed) encoder.kill('SIGKILL');
  };
  // Install every handler before launching the browser, including an early spawn failure.
  const closed = new Promise<number | null>(resolve => encoder.once('close', resolve));
  encoder.on('error', (reason: NodeJS.ErrnoException) => fail(reason.code === 'ENOENT'
    ? new Error('Recording needs FFmpeg on the service PATH.') : reason));
  encoder.stdin!.on('error', fail);
  pcm?.on('error', fail);
  encoder.stderr!.on('data', chunk => { if (diagnostics.length < 1024) diagnostics += String(chunk).slice(0, 1024); });
  encoder.stdout!.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > MAX_VIDEO_BYTES) fail(new Error('Encoded recording exceeds the 16 MiB limit'));
    else chunks.push(chunk);
  });
  const timer = setTimeout(() => fail(new Error('Recording took too long and was stopped')), FFMPEG_TIMEOUT_MS);
  const sink: RecordingSink = {
    fps: parsed.fps, audio: parsed.audio,
    // At most ten seconds of PCM (1.92 MB). Video waits for each pipe write to finish.
    samples: data => { if (error) throw error; pcm?.write(data); },
    write: pixels => new Promise<void>((resolve, reject) => {
      if (error) return reject(error);
      encoder.stdin!.write(pixels, reason => reason ? reject(error ?? reason) : resolve());
    }),
  };
  try {
    const captured = await feed(sink);
    if (captured.error) return { ...captured, video: null };
    encoder.stdin!.end();
    pcm?.end();
    const code = await closed;
    if (error) throw error;
    if (code !== 0 || !bytes) throw new Error(diagnostics.trim() || 'FFmpeg could not encode the recording');
    return { ...captured, video: Buffer.concat(chunks) };
  } finally {
    clearTimeout(timer);
    if (encoder.exitCode === null && !encoder.killed) encoder.kill('SIGKILL');
    await closed;
  }
}

export async function recordGame(snapshot: string, options: CaptureOptions, record: RecordOptions) {
  const parsed = recordSchema.parse(record);
  const limit = parsed.format === 'gif' ? 180 : MAX_FRAMES;
  if (options.frames > limit) throw new Error(`Recording is limited to ${limit} frames`);
  return encode({ ...parsed, width: SCREEN_WIDTH, height: SCREEN_HEIGHT },
    sink => captureGame(snapshot, { ...options, record: sink }));
}

interface Cell { grid: Grid; dx: number; dy: number; duration: number }
export async function animateCells(cells: Cell[], palette: string[], scale: number) {
  const left = Math.min(0, ...cells.map(c => c.dx)), top = Math.min(0, ...cells.map(c => c.dy));
  const width = cells[0]!.grid.width + Math.max(0, ...cells.map(c => c.dx)) - left;
  const height = cells[0]!.grid.height + Math.max(0, ...cells.map(c => c.dy)) - top;
  scale = Math.min(scale, Math.floor(512 / Math.max(width, height)));
  if (scale < 1) throw new Error('Animation exceeds 512 pixels per side');
  const colors = palette.map(hexColour);
  const result = await withRunSlot(() => encode({
    format: 'gif', audio: false, fps: 100, width, height, scale, ticks: cells.map(c => c.duration),
  }, async sink => {
    for (const { grid, dx, dy } of cells) {
      const pixels = Buffer.alloc(width * height * 4);
      for (let y = 0; y < grid.height; y++) for (let x = 0; x < grid.width; x++) {
        const color = grid.pixels[y * grid.width + x]!;
        if (color) pixels.set(colors[color]!, ((y + dy - top) * width + x + dx - left) * 4);
      }
      await sink.write(pixels);
    }
    return { error: null };
  }));
  return { bytes: result.video!, width: width * scale, height: height * scale, scale };
}
