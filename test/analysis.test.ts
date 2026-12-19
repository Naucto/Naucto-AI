import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openState } from '@naucto/engine/headless';
import { analyzeProject } from '../src/analysis.js';

test('analysis reports map and literal code usage without running Lua', () => {
  const open = openState(Buffer.from([0, 0]).toString('base64'));
  try {
    open.game.seedDefaults();
    open.game.setFileText(open.game.files[0]!.id, 'function _draw() gfx.draw_sprite(1, 0, 0) sound.play_music(0) sound.play_sfx(2) end');
    const report = analyzeProject(open.game);
    assert.equal(report.code.parsed, 1);
    assert.deepEqual(report.sound.literalMusic, [0]);
    assert.deepEqual(report.sound.literalSfx, [2]);
    assert.equal(report.sprites.dynamicReferences, 0);
    assert.equal(report.code.examples[0]!.kind, 'sprite');
  } finally { open.close(); }
});

test('analysis marks dynamic and invalid code as uncertain and finds duplicate nonempty sprites', () => {
  const open = openState(Buffer.from([0, 0]).toString('base64'));
  try {
    open.game.seedDefaults();
    const file = open.game.files[0]!;
    open.game.setFileText(file.id, 'function _draw() gfx.draw_sprite(n, 0, 0) end');
    const sheet = open.game.sheets[0]!;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) sheet.setPixel(16 + x, y, sheet.getPixel(8 + x, y));
    const report = analyzeProject(open.game);
    assert.equal(report.uncertain, true);
    assert.equal(report.sprites.dynamicReferences, 1);
    assert.ok(report.sprites.duplicateNonempty.some(group => group.sameAs.length > 0));
  } finally { open.close(); }
});

test('analysis caps duplicate examples and parses Lua 5.3 references by their first argument', () => {
  const open = openState(Buffer.from([0, 0]).toString('base64'));
  try {
    open.game.seedDefaults();
    const sheet = open.game.sheets[0]!;
    for (let sprite = 32; sprite < 57; sprite++) {
      const { x, y } = sheet.originOf(sprite);
      sheet.setPixel(x, y, 1);
    }
    open.game.setFileText(open.game.files[0]!.id, 'goto draw\n::draw:: gfx.draw_sprite(7, 3, 4) sound.play_music(3)');
    const report = analyzeProject(open.game);
    const duplicate = report.sprites.duplicateNonempty.find(group => group.sprite === 32)!;
    assert.ok(duplicate);
    assert.equal(duplicate.sameAs.length, 20);
    assert.equal(duplicate.sameAsCount, 24);
    assert.deepEqual(report.sound.literalMusic, [3]);
    assert.equal(report.code.examples[0]!.value, 7);
    assert.equal(report.code.exampleCount, report.code.literalReferences);
  } finally { open.close(); }
});

test('multi-cell draws, tile writes and the engine sound graph contribute to usage', async () => {
  const { soundDraftSchema, writeDraft } = await import('../src/sound.js');
  const open = openState('AAA=');
  try {
    const game = open.game;
    game.seedDefaults();
    game.setFileText(game.files[0]!.id, 'gfx.draw_sprite(1, 0, 0, 2, 2) map.set(0, 0, 7) map.flag(8)');
    writeDraft(game, 'SFX', 1, soundDraftSchema.parse({
      instruments: [{ id: 'bell' }],
      patterns: [{ id: 'hit', notes: [{ step: 0, pitch: 60, length: 1, instrument: 'bell', volume: 1 }] }],
    }));
    const { sprites, sound } = analyzeProject(game);
    const cols = game.sheets[0]!.cols;
    assert.deepEqual(sprites.luaUsage.map(row => row.sprite), [1, 2, 1 + cols, 2 + cols, 7, 8]);
    assert.ok(sound.dependencies.some(edge => edge.from === 'sfx:1' && edge.to === 'instruments:bell'));
    assert.ok(!sound.possibleUnused.includes('instruments:bell'));
  } finally { open.close(); }
});

test('audit identifies missing literals and nested draws while keeping callback uses', () => {
  const open = openState('AAA=');
  try {
    const game = open.game;
    game.seedDefaults();
    game.setFileText(game.files[0]!.id, `
function unused() end
local function callback() end
function _init() register(callback) end
function _draw()
  for i=1,3 do for j=1,3 do gfx.draw_sprite(65534,i,j) end end
  for i=1,3 do for j=1,3 do helper() end end
  sound.play_music(999)
  sound.play_sfx(999)
end`);
    const report = analyzeProject(game);
    assert.deepEqual(report.code.missingReferences.map(item => item.kind), ['sprite', 'music', 'sfx']);
    assert.deepEqual(report.code.possibleUnusedFunctions.map(f => f.name), ['unused']);
    assert.equal(report.code.nestedDrawCount, 1);
    assert.equal(report.code.nestedDraws[0]!.line, 6);
    assert.ok(report.sprites.sparseSheetCount);
    assert.ok(report.suggestions.length >= 3);
  } finally { open.close(); }
});
