import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodePng } from '../src/png.js';
import { stubPng } from './png-fixture.js';

test('decodes an RGBA PNG', () => {
  const image = decodePng(stubPng(32));
  assert.equal(image.width, 32);
  assert.deepEqual([...image.data.subarray(0, 4)], [255, 255, 255, 255]);
  assert.deepEqual([...image.data.subarray((16 * 32 + 16) * 4, (16 * 32 + 16) * 4 + 4)], [250, 20, 20, 255]);
});

test('refuses what is not a supported PNG', () => {
  assert.throws(() => decodePng(Buffer.from('GIF89a')), /Not a PNG/);
  const png = stubPng(8);
  png[24] = 16; // bit depth
  assert.throws(() => decodePng(png), /8-bit/);
});
