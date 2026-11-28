import { test } from 'node:test';
import assert from 'node:assert/strict';
import { designSfx } from '../src/sound-design.js';
import { bake, decodeWav, encodeWav, measure, projectDraft, renderDraft, soundDraftSchema, transcribeRecording, writeDraft } from '../src/sound.js';
import { game } from './project.js';

const lead = { id: 'lead', osc: 'square', env: { attack: 0.005, decay: 0.05, sustain: 0.7, release: 0.05 } };
const pattern = (id: string, notes: [number, number, number][], steps = 16) =>
  ({ id, bpm: 120, stepsPerBeat: 4, steps, notes: notes.map(([step, pitch, length]) => ({ step, pitch, length, instrument: 'lead', volume: 0.8 })) });

test('a song renders for as long as its patterns last, and what was written is heard', () => {
  const melody = pattern('a', [[0, 60, 4], [4, 64, 4], [8, 67, 4], [12, 72, 4]]);
  const rendered = renderDraft({ instruments: [lead], patterns: [melody, { ...melody, id: 'b' }], song: { name: 's', sequence: ['a', 'b'], loop: true, loopStart: 0 }, samples: [] }, { as: 'MUSIC' });
  assert.ok(rendered.duration >= 4 && rendered.duration < 4.4, `4 s of music plus the release, got ${rendered.duration}`);
  assert.equal(rendered.written.length, 8);
  assert.deepEqual(rendered.marks, [2]);
  const measured = measure(rendered);
  assert.ok(measured.audibleAsWritten && measured.audibleAsWritten.fidelity > 70, JSON.stringify(measured.audibleAsWritten));
  assert.ok(measured.peakDb < 0);
});

test('problems are reported: stolen voices, missing parts; a bright filter stays stable', () => {
  const chord = pattern('c', [0, 1, 2, 3, 4, 5].map(i => [0, 60 + i * 3, 8] as [number, number, number]));
  const crowded = renderDraft({ instruments: [lead], patterns: [chord], samples: [] }, { as: 'MUSIC' });
  assert.ok(crowded.warnings.some(w => /up to 6 notes at once and gets 5/.test(w)));
  const missing = renderDraft({ instruments: [{ ...lead, osc: 'sample', sampleId: 'kick' }], patterns: [chord], samples: [] }, { as: 'SFX' });
  assert.ok(missing.warnings.some(w => /sample kick/.test(w)));
  // A bright filter with little resonance used to blow up; the synth now keeps it stable.
  const bright = { ...lead, osc: 'saw', filter: { type: 'lp', cutoff: 8000, resonance: 0.2, envAmount: 1 } };
  const stable = renderDraft({ instruments: [bright], patterns: [pattern('p', [[0, 72, 4]])], samples: [] }, { as: 'SFX' });
  assert.deepEqual(stable.warnings, []);
  assert.ok(stable.mono.every(Number.isFinite) && stable.mono.some(v => Math.abs(v) > 0.05));
});

test('designed effects bake into samples the console can store', () => {
  const { instrument, pattern: sfx } = designSfx('coin', 'coin', { duration: 1, pitch: 0, brightness: 1, intensity: 0.8, variations: 1 }).variations[0]!;
  const rendered = renderDraft({ instruments: [instrument], patterns: [sfx], samples: [] }, { as: 'SFX' });
  const baked = bake([rendered.mono], rendered.rate, 'coin');
  assert.ok(baked.bytes > 0 && baked.bytes <= 8192);
  assert.ok(Buffer.from(baked.sample.data, 'base64').length === baked.bytes);
  assert.equal(baked.instrument.sampleId, 'coin');
  assert.ok(baked.quality.fidelity > 50);
  // The baked sample plays back through an instrument.
  const replay = renderDraft({ instruments: [baked.instrument], patterns: [{ ...sfx, notes: [{ step: 0, pitch: 60, length: 8, instrument: baked.instrument.id, volume: 1 }] }], samples: [baked.sample] }, { as: 'SFX' });
  assert.equal(replay.warnings.length, 0);
  assert.ok(replay.mono.some(v => Math.abs(v) > 0.05));
});

test('WAV recordings decode, and transcribe into drafts with an estimated loss', () => {
  const rate = 22050;
  const tone = new Float32Array(rate * 2);
  [[60, 0.1], [67, 0.6], [64, 1.1]].forEach(([pitch, start]) => {
    const f = 440 * 2 ** ((pitch! - 69) / 12);
    for (let i = 0; i < rate * 0.4; i++) tone[Math.round(start! * rate) + i] = [1, 2, 3, 4].reduce((sum, h) => sum + (0.4 / h) * Math.sin((2 * Math.PI * f * h * i) / rate), 0);
  });
  const wav = encodeWav(tone, rate);
  const decoded = decodeWav(wav);
  assert.equal(decoded.rate, rate);
  assert.ok(Math.abs(decoded.channels[0]![rate / 5]! - tone[rate / 5]!) < 1e-4);
  const result = transcribeRecording(decoded.channels, decoded.rate, { prefix: 'rec', voices: 4, listen: 2, sensitivity: 0.5, drums: false, target: 'MUSIC' });
  assert.deepEqual(result.conversion.patterns.flatMap(p => p.notes.map(n => n.pitch)), [60, 67, 64]);
  assert.ok(result.quality.fidelity > 60);
  assert.ok(Buffer.from(result.midiBase64, 'base64').subarray(0, 4).toString() === 'MThd');
  assert.throws(() => decodeWav(Buffer.from('ID3 not a wav file')), /Not a WAV/);
});

const twoTracks = {
  instruments: [lead],
  patterns: [pattern('a', [[0, 60, 4]]), pattern('b', [[0, 67, 4]])],
  song: { name: 'theme', bpm: 120, tracks: ['lead', 'bass'], sfxVoices: 1, loop: true, loopStart: 0, blocks: [{ pattern: 'a', start: 0, repeat: 2, track: 0 }, { pattern: 'b', start: 0, track: 1 }] },
};

test('a music of several tracks is read, heard and written back as it is', () => {
  const open = game(made => {
    writeDraft(made, 'MUSIC', 0, soundDraftSchema.parse(twoTracks));
    made.setInstrument({ ...made.getInstruments().get('lead')!, id: 'other' });
  });
  const song = open.getSongs().get('0')!;
  assert.deepEqual([song.tracks, song.blocks.length, song.loop, song.sfxVoices], [['lead', 'bass'], 2, true, 1]);
  const draft = projectDraft(open, 'MUSIC', 0);
  assert.deepEqual(draft.instruments.map(i => i.id), ['lead'], 'what it plays and nothing else');
  const rendered = renderDraft(draft, { as: 'MUSIC' }, open);
  assert.deepEqual(rendered.written.map(n => [n.pitch, n.start]), [[60, 0], [67, 0], [60, 2]], 'both tracks at once');
  writeDraft(open, 'MUSIC', 1, soundDraftSchema.parse(draft));
  const { blocks, ...again } = open.getSongs().get('1')!;
  assert.deepEqual(again, (({ blocks: _, ...rest }) => rest)(song));
  assert.deepEqual(blocks.map(({ id: _, ...block }) => block), song.blocks.map(({ id: _, ...block }) => block));
});

test('a draft may play what the project already has, and takes the next pattern number', () => {
  const open = game(made => writeDraft(made, 'MUSIC', 0, soundDraftSchema.parse(twoTracks)));
  const more = soundDraftSchema.parse({ patterns: [pattern('c', [[0, 72, 4]])], song: { name: 'more', sequence: ['a', 'c'] } });
  assert.deepEqual(renderDraft(more, { as: 'MUSIC' }, open).warnings, []);
  writeDraft(open, 'MUSIC', 2, more);
  const slots = [...open.getPatterns().values()].map(held => held.slot);
  assert.equal(new Set(slots).size, slots.length, 'no two patterns share a number');
  assert.throws(() => writeDraft(open, 'MUSIC', 3, soundDraftSchema.parse({ song: { sequence: ['nope'] } })), /nope/);
  assert.equal(soundDraftSchema.safeParse({ song: { sequence: ['a'], blocks: [{ pattern: 'a', start: 0 }] } }).success, false);
});
