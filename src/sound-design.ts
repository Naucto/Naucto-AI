import type { Note, Pattern } from '@naucto/engine/sound';

export const SFX_KINDS = ['coin', 'jump', 'damage', 'explosion', 'laser', 'powerup', 'select', 'door'] as const;
export type SfxKind = (typeof SFX_KINDS)[number];

const SHAPES: Record<SfxKind, { osc: string; pitches: number[]; sweep: number }> = {
  coin: { osc: 'square', pitches: [84, 91], sweep: 0 },
  jump: { osc: 'square', pitches: [48, 55, 62, 69], sweep: 0 },
  damage: { osc: 'noise', pitches: [48, 40, 32], sweep: 0 },
  explosion: { osc: 'noise', pitches: [36, 30, 26, 22, 20], sweep: 0 },
  laser: { osc: 'saw', pitches: [96, 88, 80, 72], sweep: 0 },
  powerup: { osc: 'triangle', pitches: [60, 64, 67, 72, 76, 79, 84], sweep: 0 },
  select: { osc: 'square', pitches: [72, 79], sweep: 0 },
  door: { osc: 'noise', pitches: [40, 44], sweep: 0 },
};

export interface SfxControls {
  /** 0.25–4: stretches the effect in time. */
  duration: number;
  /** -24…24 semitones. */
  pitch: number;
  /** 0–1: filter opening. */
  brightness: number;
  /** 0–1: loudness. */
  intensity: number;
  /** Deterministic alternatives, 1–4. */
  variations: number;
}

/** Editable effects built from Naucto's own synth parameters; one instrument and pattern each. */
export function designSfx(kind: SfxKind, id: string, controls: SfxControls) {
  const shape = SHAPES[kind];
  const out = [];
  for (let v = 0; v < controls.variations; v++) {
    const vid = controls.variations > 1 ? `${id}-${v + 1}` : id;
    const spread = v === 0 ? 0 : (v % 2 ? 1 : -1) * Math.ceil(v / 2) * 2;
    const length = Math.max(0.125, Math.round(controls.duration * 8) / 8);
    const notes = shape.pitches.map((p, i) => ({
      pitch: Math.max(0, Math.min(127, p + controls.pitch + spread)),
      step: Math.round(i * length * 8) / 8,
      length,
      volume: Math.max(0.05, Math.min(1, controls.intensity * (1 - i * 0.08))),
      instrument: vid,
    }));
    const steps = Math.min(64, Math.max(16, Math.ceil((notes.at(-1)!.step + length) / 16) * 16));
    out.push({
      instrument: {
        id: vid, name: `${kind} ${v + 1}`, osc: shape.osc, duty: 0.5, detune: 0, glide: kind === 'laser' ? 0.02 : 0,
        env: { attack: 0.001, decay: 0.04 * controls.duration, sustain: kind === 'explosion' ? 0.2 : 0.3, release: 0.03 * controls.duration },
        vibrato: { rate: 0, depth: 0, delay: 0 }, arp: { rate: 0 },
        filter: controls.brightness >= 0.95 ? { type: 'off', cutoff: 8000, resonance: 0, envAmount: 0 } : { type: 'lp', cutoff: Math.round(400 + controls.brightness * 7600), resonance: 0.2, envAmount: 0.5 },
        volume: Math.max(0.05, Math.min(1, 0.3 + controls.intensity * 0.5)), pan: 0, colour: 4,
      },
      pattern: { id: `${vid}-pattern`, slot: 0, name: `${kind} ${v + 1}`, bpm: 180, stepsPerBeat: 8, steps, notes },
    });
  }
  return { variations: out, notice: 'Drafts: hear one with render_sound, then write it with write_sound (category SFX, an unused slot).' };
}

/**
 * Deterministic variations of an existing pattern: the assistant composes, these keep the result on
 * the grid and inside the voice budget. They are not a learned continuation.
 */
export function varyPattern(source: Pattern, how: 'transpose' | 'invert' | 'retrograde' | 'rhythm' | 'thin', amount: number, newId: string) {
  const notes = source.notes.map(n => ({ ...n }));
  const pitches = notes.map(n => n.pitch);
  const axis = pitches.length ? (Math.max(...pitches) + Math.min(...pitches)) / 2 : 60;
  let out: Note[];
  switch (how) {
    case 'transpose': out = notes.map(n => ({ ...n, pitch: n.pitch + amount })); break;
    case 'invert': out = notes.map(n => ({ ...n, pitch: Math.round(2 * axis - n.pitch) })); break;
    case 'retrograde': out = notes.map(n => ({ ...n, step: Math.max(0, source.steps - n.step - n.length) })); break;
    case 'rhythm': out = notes.map((n, i) => ({ ...n, step: Math.min(source.steps - 0.125, i % 2 ? n.step + Math.max(0.125, amount / 8) : n.step) })); break;
    case 'thin': out = notes.filter((_, i) => i % Math.max(2, amount) === 0); break;
  }
  out = out.filter(n => n.pitch >= 0 && n.pitch <= 127).map(n => ({ ...n, step: Math.round(n.step * 8) / 8 }));
  return { pattern: { ...source, id: newId, notes: out }, notice: 'Draft: hear it with render_sound, then include it in write_sound.' };
}
