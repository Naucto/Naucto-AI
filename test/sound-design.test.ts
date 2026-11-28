import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodePattern } from '@naucto/engine/sound';
import { designSfx, varyPattern } from '../src/sound-design.js';

test('SFX designs stay in range and give distinct variations', () => {
  const { variations } = designSfx('laser', 'zap', { duration: 1, pitch: 30 - 30, brightness: 0.4, intensity: 1, variations: 3 });
  assert.equal(variations.length, 3);
  assert.ok(variations.every(v => v.pattern.notes.every(n => n.pitch >= 0 && n.pitch <= 127 && n.step + n.length <= v.pattern.steps)));
  assert.notDeepEqual(variations[0]!.pattern.notes.map(n => n.pitch), variations[1]!.pattern.notes.map(n => n.pitch));
  assert.equal(variations[0]!.instrument.filter.type, 'lp');
});

test('pattern variations keep notes on the grid', () => {
  const source = decodePattern({ id: 'p', steps: 16, notes: [{ step: 0, pitch: 60, length: 1, instrument: 'i', volume: 1 }, { step: 4, pitch: 67, length: 2, instrument: 'i', volume: 1 }] })!;
  assert.deepEqual(varyPattern(source, 'invert', 0, 'v').pattern.notes.map(n => n.pitch), [67, 60]);
  assert.deepEqual(varyPattern(source, 'retrograde', 0, 'v').pattern.notes.map(n => n.step), [15, 10]);
  assert.equal(varyPattern(source, 'transpose', 100, 'v').pattern.notes.length, 0);
});
