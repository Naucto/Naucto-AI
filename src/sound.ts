import type { EditableGame } from '@naucto/engine/headless';
import {
  analyseAudio, convertMidi, decodeInstrument, decodePattern, decodeSample, decodeSong, defaultInstrument, encodeSample, instrumentsIn, type Instrument,
  MAX_SAMPLE_SECONDS, type MidiImport, nextPatternSlot, type Pattern, patternsIn, renderOffline, SAMPLE_RATE, scoreImport, scoreNotes, scoreSample, type ScoredNote,
  type Sfx, type Song, songInSequence, type SoundLibrary, toSampleBytes, transcribe, VOICES, writeMidi,
} from '@naucto/engine/sound';
import { z } from 'zod';
import { pianoRoll, spectrogram, stacked, waveform } from './render.js';

/*
 * Sounds as the assistant writes them, heard and looked at offline. What an instrument, a pattern or
 * a music is, its defaults and how it is played are the engine's; here is only the shape of a draft
 * and what is said about a render.
 */

const draftId = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const songSchema = z.object({
  name: z.string().max(100).default('draft'), bpm: z.number().min(40).max(240).optional(), loop: z.boolean().default(false), loopStart: z.number().min(0).default(0), loopEnd: z.number().min(0).optional(),
  /** Patterns one after the other on a single track... */
  sequence: z.array(draftId).min(1).optional(),
  /** ...or the timeline itself: named tracks, and blocks placed on them in bars. */
  tracks: z.array(z.string().max(40)).min(1).max(VOICES).optional(), sfxVoices: z.number().int().min(0).max(VOICES - 1).optional(),
  blocks: z.array(z.object({ pattern: draftId, start: z.number().min(0), repeat: z.number().int().min(1).max(64).default(1), track: z.number().int().min(0).max(VOICES - 1).default(0) })).min(1).max(512).optional(),
}).strict().refine(song => (song.sequence === undefined) !== (song.blocks === undefined), 'Give a song either a sequence or blocks');
export const soundDraftSchema = z.object({
  instruments: z.array(z.record(z.unknown())).max(32).default([]),
  patterns: z.array(z.record(z.unknown())).max(64).default([]),
  song: songSchema.optional(),
  samples: z.array(z.object({ id: draftId, data: z.string().max(11000) }).strict()).max(8).default([]),
});
export type SoundDraft = z.infer<typeof soundDraftSchema>;

export function instrumentOf(raw: Record<string, unknown>): Instrument {
  const made = decodeInstrument(raw);
  if (!made) throw new Error('An instrument needs an id');
  return made;
}
export function patternOf(raw: Record<string, unknown>): Pattern {
  const made = Array.isArray(raw.notes) ? decodePattern(raw) : null;
  if (!made?.id) throw new Error('A pattern needs an id and notes');
  return { ...made, name: made.name || made.id };
}
export function songOf(draft: NonNullable<SoundDraft['song']>, patterns: ReadonlyMap<string, Pattern>): Song {
  const { sequence, blocks, tracks, ...said } = draft;
  const missing = (sequence ?? patternsIn({ blocks: blocks as Song['blocks'] })).find(id => !patterns.has(id));
  if (missing !== undefined) throw new Error(`The song names pattern ${missing}, which neither the draft nor the project has`);
  if (sequence) return songInSequence(sequence, patterns, said);
  const rows = tracks ?? [''];
  const past = blocks!.find(block => block.track >= rows.length);
  if (past) throw new Error(`A block sits on track ${past.track}, and there are ${rows.length}`);
  return decodeSong({ bpm: patterns.get(blocks![0]!.pattern)?.bpm, ...said, tracks: rows, blocks: blocks!.map((block, i) => ({ id: `b${i}`, ...block })) })!;
}
export function sfxOf({ name, bpm, stepsPerBeat, steps, notes }: Pattern): Sfx { return { name, bpm, stepsPerBeat, steps, notes }; }

/** A draft with the project's own library under it, so it may play what is already there. */
export function libraryOf(draft: SoundDraft, game?: EditableGame): SoundLibrary {
  const patterns = new Map(game?.getPatterns());
  for (const raw of draft.patterns) {
    const pattern = patternOf(raw);
    const held = patterns.get(pattern.id);
    // A number is what the code plays a pattern by: one written without takes the next free.
    patterns.set(pattern.id, { ...pattern, slot: typeof raw.slot === 'number' ? raw.slot : held?.slot ?? nextPatternSlot(patterns.values()) });
  }
  return {
    instruments: new Map([...(game?.getInstruments() ?? []), ...draft.instruments.map(raw => { const made = instrumentOf(raw); return [made.id, made] as const; })]),
    patterns,
    samples: new Map([...(game?.getSamples() ?? []), ...draft.samples.map(sample => [sample.id, sample.data] as const)]),
  };
}

/** Writes a draft into a music or sound effect slot, with everything it brings. */
export function writeDraft(game: EditableGame, category: 'MUSIC' | 'SFX', slot: number, draft: SoundDraft): void {
  for (const { id, data } of draft.samples) {
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > 8192 || bytes.toString('base64') !== data) throw new Error('Sample must be valid base64 PCM, at most 8192 bytes');
    game.samples.set(id, data);
  }
  const library = libraryOf(draft, game);
  for (const raw of draft.instruments) game.setInstrument(library.instruments.get(String(raw.id))!);
  if (category === 'SFX') {
    const first = draft.patterns[0];
    if (!first) throw new Error('SFX needs a pattern');
    game.setSfx(slot, sfxOf(patternOf(first)));
    return;
  }
  if (!draft.song) throw new Error('Music needs a song');
  for (const raw of draft.patterns) game.setPattern(library.patterns.get(String(raw.id))!);
  game.setSong(slot, songOf(draft.song, library.patterns));
}

/** What is in a slot, in the shape write_sound takes: a music keeps its tracks and its blocks. */
export function projectDraft(game: EditableGame, category: 'MUSIC' | 'SFX', slot: number): SoundDraft {
  const song = category === 'MUSIC' ? game.getSongs().get(String(slot)) : undefined;
  const sfx = category === 'SFX' ? game.getSfx().get(String(slot)) : undefined;
  if (!song && !sfx) throw new Error(`Nothing in ${category} slot ${slot}`);
  const patterns = song ? patternsIn(song).flatMap(id => game.getPatterns().get(id) ?? []) : [{ id: `sfx${slot}`, ...sfx! }];
  const used = new Set(patterns.flatMap(instrumentsIn));
  const instruments = [...game.getInstruments().values()].filter(held => used.has(held.id));
  const samples = new Set(instruments.map(held => held.sampleId));
  return {
    instruments: instruments as unknown as Record<string, unknown>[],
    patterns: patterns as unknown as Record<string, unknown>[],
    song: song && { ...song, blocks: song.blocks.map(({ pattern, start, repeat, track }) => ({ pattern, start, repeat, track })) },
    samples: [...game.getSamples()].filter(([id]) => samples.has(id)).map(([id, data]) => ({ id, data })),
  };
}

/* ------------------------------------------------------------------ rendering */

export interface RollNote { start: number; end: number; pitch: number; volume: number; lane: number; drum: boolean }
export interface Rendered { mono: Float32Array; rate: number; written: RollNote[]; lanes: string[]; marks: number[]; duration: number; warnings: string[] }

export function renderDraft(draft: SoundDraft, options: { as: 'MUSIC' | 'SFX'; maxSeconds?: number }, game?: EditableGame): Rendered {
  const library = libraryOf(draft, game);
  const maxSeconds = Math.min(options.maxSeconds ?? 30, 120);
  const first = draft.patterns[0];
  const song = draft.song ?? { name: 'draft', loop: false, loopStart: 0, sequence: draft.patterns.map(raw => String(raw.id)) };
  if (!first && (options.as === 'SFX' || !draft.song)) throw new Error('Nothing to play: give a pattern');
  const sound = renderOffline(library, options.as === 'SFX' ? { sheet: patternOf(first!) } : { song: songOf(song, library.patterns) }, { maxSeconds });
  const warnings: string[] = [];
  const lanes: string[] = [];
  const written = sound.notes.map(note => {
    const instrument = library.instruments.get(note.instrument);
    if (!instrument) warnings.push(`Notes name instrument ${note.instrument}, which neither the draft nor the project has: they are silent.`);
    else if (instrument.osc === 'sample' && instrument.sampleId && !library.samples.has(instrument.sampleId)) warnings.push(`Instrument ${instrument.id} plays sample ${instrument.sampleId}, which is missing: it is silent.`);
    let lane = lanes.indexOf(note.instrument);
    if (lane < 0) lane = lanes.push(note.instrument) - 1;
    return { start: note.start, end: note.end, pitch: note.pitch, volume: note.volume, lane, drum: instrument?.osc === 'noise' };
  });
  for (const { track, needs, given } of sound.short) warnings.push(`Track ${track} plays up to ${needs} notes at once and gets ${given} of the ${VOICES} voices: the oldest are cut.`);
  if (sound.writtenSeconds > maxSeconds) warnings.push(`Rendered the first ${maxSeconds} s of ${sound.writtenSeconds.toFixed(1)} s.`);
  if (sound.broken) warnings.push(`${(sound.broken / sound.rate).toFixed(2)} s rendered as silence: a parameter is not a number.`);
  return { mono: sound.mono, rate: sound.rate, written, lanes, marks: sound.marks, duration: sound.mono.length / sound.rate, warnings: [...new Set(warnings)] };
}

const db = (v: number): number => Math.round(20 * Math.log10(Math.max(v, 1e-6)) * 10) / 10;

/** Levels, and how much of what was written can actually be heard in the render. */
export function measure(rendered: Rendered) {
  const { mono } = rendered;
  let peak = 0, sum = 0, hot = 0;
  for (const v of mono) { const a = Math.abs(v); if (a > peak) peak = a; sum += v * v; if (a > 0.95) hot++; }
  const scored: ScoredNote[] = rendered.written.map(n => ({ start: n.start, end: n.end, pitch: n.pitch, velocity: Math.round(n.volume * 127), drum: n.drum }));
  const audible = mono.length ? scoreNotes(analyseAudio([mono], rendered.rate), scored) : null;
  return {
    seconds: Math.round(rendered.duration * 100) / 100,
    peakDb: db(peak),
    rmsDb: db(Math.sqrt(sum / Math.max(1, mono.length))),
    saturatedPercent: Math.round((1000 * hot) / Math.max(1, mono.length)) / 10,
    writtenNotes: rendered.written.length,
    /** Agreement between the written notes and what a listener picks out of the render. */
    audibleAsWritten: audible,
    notice: 'audibleAsWritten compares the notes you wrote with what the rendered audio sounds like: low harmony means notes are masked, stolen or out of range; low rhythm means attacks are smeared (slow attack, long release, glide).',
  };
}

export const pianoRollOf = (rendered: Rendered, label: string) =>
  pianoRoll(rendered.written, Math.max(rendered.duration, 0.1), { lanes: rendered.lanes, marks: rendered.marks, label });

export function soundPictures(rendered: Rendered, label: string) {
  return stacked([
    pianoRoll(rendered.written, Math.max(rendered.duration, 0.1), { lanes: rendered.lanes, marks: rendered.marks, label: `${label} - notes as written` }),
    waveform(rendered.mono, rendered.rate, { label: 'waveform (red: at full scale)' }),
    spectrogram(rendered.mono, rendered.rate, { label: 'spectrogram 0-8 kHz' }),
  ]);
}

/* ------------------------------------------------------------------ recordings */

/** A PCM (8/16/24/32-bit) or 32-bit float WAV file, channel by channel. */
export function decodeWav(bytes: Buffer): { channels: Float32Array[]; rate: number } {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') throw new Error('Not a WAV file; convert MP3 or OGG to WAV first, or import it in the editor');
  let format = 0, count = 0, rate = 0, bits = 0, data: Buffer | null = null;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = bytes.toString('latin1', at, at + 4), size = bytes.readUInt32LE(at + 4);
    const body = bytes.subarray(at + 8, Math.min(bytes.length, at + 8 + size));
    if (id === 'fmt ') {
      format = body.readUInt16LE(0); count = body.readUInt16LE(2); rate = body.readUInt32LE(4); bits = body.readUInt16LE(14);
      if (format === 0xfffe && body.length >= 26) format = body.readUInt16LE(24);
    } else if (id === 'data') data = body;
    at += 8 + size + (size & 1);
  }
  if (!data || !count || !rate) throw new Error('The WAV file has no audio');
  if (!((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && bits === 32))) throw new Error('Unsupported WAV encoding: use PCM or 32-bit float');
  const width = bits / 8, frames = Math.floor(data.length / (width * count));
  const channels = Array.from({ length: count }, () => new Float32Array(frames));
  for (let f = 0; f < frames; f++) for (let c = 0; c < count; c++) {
    const at = (f * count + c) * width;
    channels[c]![f] = format === 3 ? data.readFloatLE(at)
      : bits === 8 ? (data[at]! - 128) / 128
      : bits === 16 ? data.readInt16LE(at) / 32768
      : bits === 24 ? data.readIntLE(at, 3) / 8388608
      : data.readInt32LE(at) / 2147483648;
  }
  return { channels, rate };
}

/** Mono 16-bit WAV of rendered audio. */
export function encodeWav(mono: Float32Array, rate: number): Buffer {
  const out = Buffer.alloc(44 + mono.length * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + mono.length * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(mono.length * 2, 40);
  mono.forEach((v, i) => out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
  return out;
}

/**
 * A sample from audio: mono, 8 kHz, signed 8-bit, at most a second, which is what the console
 * stores. The quality is the share of the sound's energy that survives the cut and the 4 kHz limit.
 */
export function bake(channels: Float32Array[], rate: number, id: string, root = 60) {
  const bytes = toSampleBytes(channels, rate);
  const analysis = analyseAudio(channels, rate, 10);
  const seconds = bytes.length / SAMPLE_RATE;
  const decoded = decodeSample(encodeSample(bytes));
  const warnings: string[] = [];
  if ((channels[0]?.length ?? 0) / rate > MAX_SAMPLE_SECONDS) warnings.push(`Cut to ${MAX_SAMPLE_SECONDS} s, the longest a sample may be.`);
  return {
    sample: { id, data: encodeSample(bytes) },
    bytes: bytes.length,
    quality: scoreSample(analysis, seconds),
    instrument: { ...defaultInstrument(`${id}-inst`, id), osc: 'sample' as const, sampleId: id, sampleRoot: root, env: { attack: 0.001, decay: 0.05, sustain: 1, release: 0.05 } },
    picture: waveform(decoded, SAMPLE_RATE, { label: `${id}: ${bytes.length} bytes at 8 kHz, 8-bit` }),
    warnings,
  };
}

export interface TranscribeRequest {
  prefix: string;
  voices: number;
  listen: number;
  sensitivity: number;
  drums: boolean;
  target: 'MUSIC' | 'SFX';
  bpm?: number;
  firstSlot?: number;
}

/** A recording to native drafts, as the editor's import does, with the estimated loss. */
export function transcribeRecording(channels: Float32Array[], rate: number, request: TranscribeRequest) {
  const heard = transcribe(channels, rate, { voices: request.listen, sensitivity: request.sensitivity, drums: request.drums, maxSeconds: 180 });
  let conversion: MidiImport = convertMidi(heard.midi, {
    prefix: request.prefix,
    voices: request.target === 'SFX' ? Math.min(request.voices, 2) : request.voices,
    bpm: request.bpm,
    firstSlot: request.firstSlot,
  });
  const warnings = [...conversion.report.warnings];
  if (heard.truncated) warnings.push('Only the first three minutes were transcribed.');
  if (request.target === 'SFX' && conversion.patterns.length > 1) {
    const first = conversion.patterns[0]!;
    conversion = { ...conversion, patterns: [first], song: { ...conversion.song, sequence: [first.id] } };
    warnings.push('A sound effect is one pattern: only the start was kept.');
  }
  return {
    conversion,
    quality: scoreImport(heard.analysis, conversion),
    tracks: heard.midi.tracks.map(t => ({ name: t.name, notes: t.notes.length })),
    midiBase64: Buffer.from(writeMidi(heard.midi)).toString('base64'),
    warnings,
  };
}
