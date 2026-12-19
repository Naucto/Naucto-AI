import { convertMidi, INSTRUMENT_PRESETS, readMidi, usersOfSound } from '@naucto/engine/sound';
import type { EditableGame } from '@naucto/engine/headless';
import { z } from 'zod';
import { previewLink } from '../media.js';
import { bake, decodeWav, encodeWav, instrumentOf, measure, pianoRollOf, projectDraft, renderDraft, soundDraftSchema, soundPictures, transcribeRecording, writeDraft } from '../sound.js';
import { designSfx, SFX_KINDS, varyPattern } from '../sound-design.js';
import { saveSource } from '../session.js';
import { detail, READ, type Register, text, UNTRUSTED, withPicture } from './shared.js';

const category = z.enum(['MUSIC', 'SFX']);
const slot = z.number().int().min(0).max(255);
const parts = z.enum(['instruments', 'patterns', 'songs', 'sfx', 'samples']);
const draftInput = z.union([z.object({ category, slot }).strict(), z.object({ as: category, draft: soundDraftSchema }).strict()]);
const resolveDraft = (input: z.infer<typeof draftInput>, game: EditableGame) => 'draft' in input
  ? { as: input.as, draft: input.draft, label: 'draft' }
  : { as: input.category, draft: projectDraft(game, input.category, input.slot), label: `${input.category} ${input.slot}` };

export const soundTools: Register = (server, session) => {
  server.registerTool('read_sound', {
    description: `Sound library. Filter instruments and patterns by id. Summary gives counts and up to 20 IDs per category. read_sound_slot gives one song or effect in the shape write_sound takes. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), ids: z.array(z.string()).max(50).optional(), detail }, annotations: READ,
  }, async ({ source, ids, detail: level }) => session.read(source, game => {
    const wanted = (key: string) => !ids || ids.includes(key);
    const pick = <T>(map: ReadonlyMap<string, T>) => Object.fromEntries([...map].filter(([key]) => wanted(key)));
    if (level === 'summary') {
      const inventory = (map: ReadonlyMap<string, unknown>, filter = false) => {
        const selected = filter ? [...map.keys()].filter(wanted) : [...map.keys()];
        return { count: selected.length, ids: selected.slice(0, 20) };
      };
      return text({ instruments: inventory(game.getInstruments(), true), patterns: inventory(game.getPatterns(), true), songs: inventory(game.getSongs()), sfx: inventory(game.getSfx()), samples: inventory(game.getSamples()) });
    }
    return text({ instruments: pick(game.getInstruments()), patterns: pick(game.getPatterns()), songs: Object.fromEntries(game.getSongs()), sfx: Object.fromEntries(game.getSfx()), samples: [...game.getSamples().keys()] });
  }));

  server.registerTool('read_sound_slot', {
    description: `A music or a sound effect with everything it plays, as the draft write_sound takes: a music keeps its tracks and blocks. Edit that and write it back. ${UNTRUSTED}`,
    inputSchema: { source: saveSource.default('draft'), category, slot }, annotations: READ,
  }, async ({ source, category: kind, slot: at }) => session.read(source, game => text(projectDraft(game, kind, at))));

  server.registerTool('read_instrument_presets', {
    description: 'The instruments the SOUND tab offers to start from. Give one an id and a name and it is an instrument of a draft.',
    annotations: READ,
  }, async () => text(INSTRUMENT_PRESETS));

  server.registerTool('write_sound', {
    description: 'Write a music or a sound effect into a slot of the AI draft, with its instruments, patterns and samples. Other slots are kept, and what the project already has need not be given again. A music is either a `sequence` of patterns on one track, or `tracks` and `blocks` placed on them in bars: one read with read_sound_slot keeps its blocks. A sound effect is its first pattern. Hear it with render_sound first.',
    inputSchema: { category, slot, draft: soundDraftSchema },
  }, async ({ category: kind, slot: at, draft }) => text(await session.edit(game => writeDraft(game, kind, at, draft))));

  server.registerTool('write_instruments', {
    description: 'Write instruments of the AI draft on their own: new ones, or others in place of those with the same id (what is left out takes the default of a new instrument, so give the whole of it).',
    inputSchema: { instruments: soundDraftSchema.shape.instruments },
  }, async ({ instruments }) => text(await session.edit(game => {
    for (const raw of instruments) game.setInstrument(instrumentOf(raw));
  })));

  server.registerTool('remove_sound', {
    description: 'Remove an instrument, pattern, music (songs, by slot), sound effect (sfx, by slot) or sample from the AI draft. Refused while something still plays it.',
    inputSchema: { part: parts, id: z.string().min(1).max(100) },
  }, async ({ part, id }) => text(await session.edit(game => {
    const users = usersOfSound(game, part, id);
    if (users.length) throw new Error(`Still used by ${users.slice(0, 10).join(', ')}`);
    const held = { instruments: game.getInstruments(), patterns: game.getPatterns(), songs: game.getSongs(), sfx: game.getSfx(), samples: game.getSamples() }[part];
    if (!held.has(id)) throw new Error(`No ${part} ${id}`);
    game.removeSound(part, id);
  })));

  server.registerTool('render_sound', {
    description: 'Play a sound offline on the console\'s own synth and look at it: piano roll of the notes as written (colour = instrument, dashes = block boundaries), waveform, spectrogram; with levels, voice-stealing warnings and audibleAsWritten, how much of what you wrote is actually heard. Give a project slot, or a draft in the shape write_sound takes. Set audio=true for a playable WAV resource. Writes nothing.',
    inputSchema: { source: draftInput, maxSeconds: z.number().min(0.5).max(120).default(30), detail, audio: z.boolean().default(false) }, annotations: READ,
  }, async ({ source, maxSeconds, detail: level, audio }) => session.read('draft', (game, save) => {
    const { as, draft, label } = resolveDraft(source, game);
    const rendered = renderDraft(draft, { as, maxSeconds }, game);
    const { notice, ...metrics } = measure(rendered);
    const result = withPicture(soundPictures(rendered, label), level === 'summary'
      ? { ...metrics, warnings: rendered.warnings.slice(0, 5), warningCount: rendered.warnings.length }
      : { ...metrics, notice, warnings: rendered.warnings });
    if (!audio) return result;
    const link = previewLink(session, save.revision, 'wav', encodeWav(rendered.mono, rendered.rate));
    return { content: [...result.content, link] };
  }));

  server.registerTool('design_sfx', {
    description: 'Editable effects built from Naucto synth parameters, with deterministic variations. Writes nothing.',
    inputSchema: {
      kind: z.enum(SFX_KINDS), id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/),
      duration: z.number().min(0.25).max(4).default(1), pitch: z.number().int().min(-24).max(24).default(0),
      brightness: z.number().min(0).max(1).default(1), intensity: z.number().min(0).max(1).default(0.7),
      variations: z.number().int().min(1).max(4).default(1),
    },
    annotations: READ,
  }, async ({ kind, id, ...controls }) => text(designSfx(kind, id, controls)));

  server.registerTool('vary_pattern', {
    description: 'Deterministic variation of an existing pattern (transpose, invert, retrograde, rhythm shift, thinning) for building sections from a theme. Writes nothing.',
    inputSchema: { patternId: z.string(), how: z.enum(['transpose', 'invert', 'retrograde', 'rhythm', 'thin']), amount: z.number().int().min(-24).max(24).default(0), newId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/) },
    annotations: READ,
  }, async ({ patternId, how, amount, newId }) => session.read('draft', game => {
    const pattern = game.getPatterns().get(patternId);
    if (!pattern) throw new Error('No such pattern');
    return text(varyPattern(pattern, how, amount, newId));
  }));

  server.registerTool('convert_midi', {
    description: 'Convert a Standard MIDI file (format 0/1) into native instrument/pattern/song drafts with a loss report. Tempo changes are flattened, sustain is baked in, drums map to noise. Writes nothing.',
    inputSchema: {
      base64: z.string().max(349528).regex(/^[A-Za-z0-9+/]*={0,2}$/), prefix: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
      voices: z.number().int().min(1).max(5).default(4), tracks: z.array(z.number().int().min(0)).optional(),
      strategy: z.enum(['outer', 'first']).default('outer'), bpm: z.number().int().min(40).max(240).optional(), firstSlot: z.number().int().min(0).max(99).optional(),
    },
    annotations: READ,
  }, async ({ base64, ...options }) => {
    const parsed = readMidi(Buffer.from(base64, 'base64'));
    const clean = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) as unknown as Parameters<typeof convertMidi>[1];
    return text({ tracks: parsed.tracks.map(t => ({ index: t.index, name: t.name, notes: t.notes.length, percussion: t.percussion, program: t.program })), ...convertMidi(parsed, clean) });
  });

  server.registerTool('bake_sample', {
    description: 'Turn sound into a console sample (mono, 8 kHz, 8-bit, at most 1.024 s): render a draft (e.g. a layered drum or a chord made with the synth) or one instrument note, or take a WAV. Returns the sample for write_sound\'s `samples`, an instrument that plays it, the estimated quality kept, and a waveform of the baked result. Writes nothing.',
    inputSchema: {
      id: z.string().regex(/^[a-zA-Z0-9_-]{1,60}$/),
      from: z.union([
        draftInput,
        z.object({ instrument: z.record(z.unknown()), pitch: z.number().int().min(0).max(127).default(60), seconds: z.number().min(0.02).max(1.024).default(0.5) }).strict(),
        z.object({ wavBase64: z.string().max(2_000_000) }).strict(),
      ]),
      root: z.number().int().min(0).max(127).optional(),
    },
    annotations: READ,
  }, async ({ id, from, root }) => {
    let channels: Float32Array[], rate: number, pitch = root ?? 60;
    if ('wavBase64' in from) ({ channels, rate } = decodeWav(Buffer.from(from.wavBase64, 'base64')));
    else if ('instrument' in from) {
      const instrument = { ...from.instrument, id: 'baked' };
      const steps = Math.max(1, Math.round(from.seconds * 8)) / 8;
      const rendered = renderDraft({ instruments: [instrument], patterns: [{ id: 'bake', bpm: 60, stepsPerBeat: 1, steps: Math.ceil(steps) + 1, notes: [{ step: 0, pitch: from.pitch, length: steps, instrument: 'baked', volume: 1 }] }], samples: [] }, { as: 'SFX', maxSeconds: 1.1 });
      channels = [rendered.mono]; rate = rendered.rate; pitch = root ?? from.pitch;
    } else {
      const rendered = await session.read('draft', game => { const { as, draft } = resolveDraft(from, game); return renderDraft(draft, { as, maxSeconds: 1.1 }, game); });
      channels = [rendered.mono]; rate = rendered.rate;
    }
    const { picture, ...baked } = bake(channels, rate, id, pitch);
    return withPicture(picture, { ...baked, notice: 'Put `sample` in the samples of write_sound and `instrument` in its instruments.' });
  });

  server.registerTool('transcribe_audio', {
    description: 'Transcribe a WAV recording (PCM or float; convert MP3/OGG first) into native instrument/pattern/song drafts, with the estimated quality loss, a piano roll of the result and the transcription as MIDI. The same analysis the editor\'s import runs. People can also import recordings themselves in the SOUND tab. Writes nothing.',
    inputSchema: {
      wavBase64: z.string().max(12_000_000), prefix: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/),
      target: z.enum(['MUSIC', 'SFX']).default('MUSIC'), listen: z.number().int().min(1).max(6).default(4), voices: z.number().int().min(1).max(5).default(4),
      sensitivity: z.number().min(0).max(1).default(0.5), drums: z.boolean().default(true),
      bpm: z.number().int().min(40).max(240).optional(), firstSlot: z.number().int().min(0).max(99).optional(),
    },
    annotations: READ,
  }, async ({ wavBase64, ...request }) => {
    const { channels, rate } = decodeWav(Buffer.from(wavBase64, 'base64'));
    const result = transcribeRecording(channels, rate, request);
    const rendered = renderDraft({ instruments: result.conversion.instruments as unknown as Record<string, unknown>[], patterns: result.conversion.patterns, song: result.conversion.song, samples: [] }, { as: request.target, maxSeconds: 60 });
    return withPicture(pianoRollOf(rendered, 'transcription'), { ...result, writeSound: { category: request.target, draft: { instruments: result.conversion.instruments, patterns: result.conversion.patterns, ...(request.target === 'MUSIC' ? { song: result.conversion.song } : {}) } } });
  });
};
