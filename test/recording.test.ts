import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { browserAvailable, toolAvailable } from './preview-support.js';
import { recordSchema } from '../src/recording.js';

test('record schema applies safe defaults and rejects unsupported settings', () => {
  assert.deepEqual(recordSchema.parse({}), { fps: 30, audio: true, scale: 1 });
  assert.throws(() => recordSchema.parse({ fps: 24 }), /Invalid input/);
  assert.throws(() => recordSchema.parse({ scale: 4 }), /too_big/);
});


test('recording produces an MP4 with video and audio readable by ffprobe', { skip: !toolAvailable('ffmpeg') || !toolAvailable('ffprobe') || !browserAvailable }, async () => {
  const { recordGame } = await import('../src/recording.js');
  const { state } = await import('./project.js');
  const { soundDraftSchema, writeDraft } = await import('../src/sound.js');
  const lead = { id: 'lead', osc: 'square', env: { attack: 0.005, decay: 0.05, sustain: 0.7, release: 0.05 } };
  const snapshot = state(game => {
    writeDraft(game, 'MUSIC', 0, soundDraftSchema.parse({
      instruments: [lead], patterns: [{ id: 'theme', bpm: 120, stepsPerBeat: 4, steps: 16, notes: [{ step: 0, pitch: 60, length: 8, instrument: 'lead', volume: 0.8 }] }],
      song: { name: 'theme', sequence: ['theme'], loop: true, loopStart: 0 }, samples: [],
    }));
    game.setFileText(game.files[0]!.id, 'function _init() sound.play_music(0) end');
  });
  const video = await recordGame(snapshot, { frames: 120, held: [] }, { fps: 30, audio: true, scale: 1 });
  assert.ok(video.video);
  assert.equal(video.error, null);
  const metadata = execFileSync('ffprobe', ['-v', 'error', '-f', 'mp4', '-i', 'pipe:0', '-show_entries', 'stream=codec_type,duration', '-of', 'json'], { input: video.video, encoding: 'utf8' });
  const streams = JSON.parse(metadata).streams as { codec_type: string; duration: string }[];
  assert.deepEqual(streams.map(stream => stream.codec_type).sort(), ['audio', 'video']);
  const durations = streams.map(stream => Number(stream.duration));
  assert.ok(durations.every(duration => Math.abs(duration - 2) <= 1 / 30), metadata);
  assert.ok(Math.abs(durations[0]! - durations[1]!) <= 1 / 30, metadata);
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-map', '0:a:0', '-f', 's16le', '-'], { input: video.video! });
  let peak = 0;
  for (let at = 0; at + 1 < pcm.length; at += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(at)));
  assert.ok(peak > 100, `expected audible PCM, peak=${peak}`);
});

test('GIFs use per-frame offsets, transparent index zero and exact cumulative timing', { skip: !toolAvailable('ffmpeg') || !toolAvailable('ffprobe') }, async () => {
  const { animateCells } = await import('../src/recording.js');
  const cells = [3, 5, 7].map((duration, dx) => ({ grid: { width: 2, height: 1, pixels: [0, 1] }, dx, dy: 0, duration }));
  const gif = await animateCells(cells, ['#000000', '#ff1600'], 4);
  assert.deepEqual([gif.width, gif.height], [16, 4]);
  // Each GIF packet carries its display duration, including the final frame's delay.
  const durations = execFileSync('ffprobe', ['-v', 'error', '-i', 'pipe:0', '-show_entries', 'packet=duration_time', '-of', 'csv=p=0'], { input: gif.bytes, encoding: 'utf8' });
  assert.deepEqual(durations.trim().split('\n').map(Number), [0.05, 0.08, 0.12]);
  const rgba = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { input: gif.bytes });
  assert.equal(rgba.length, 3 * 16 * 4 * 4);
  for (let frame = 0; frame < 3; frame++) {
    const start = frame * 16 * 4 * 4;
    for (let x = 0; x < 16; x++) {
      const px = start + x * 4;
      if (Math.floor(x / 4) === frame + 1) assert.equal(rgba.readUInt32BE(px), 0xff1600ff);
      else assert.equal(rgba[px + 3], 0);
    }
  }
  assert.throws(() => recordSchema.parse({ format: 'gif', audio: true }), /audio/);
});
