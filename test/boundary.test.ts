import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * What a save is and how it is read, edited, compared and merged is the engine's alone, built from
 * the Frontend. This service must not know how a document is made: it opens one with `openState` and
 * uses the game it gets.
 */
const FORBIDDEN: [RegExp, string][] = [
  [/from 'yjs'/, 'reads a document itself'],
  [/\.(getMap|getArray|getText)\(/, 'reaches into a document'],
  [/\b(KEYS|ENTRY_KEYS|META_KEYS|LEGACY_KEYS)\b/, 'names the keys of a document'],
  [/JSON\.parse\((?!raw\b|await readFile|Buffer)/, 'decodes a stored entry itself'],
  [/__netobj__/, 'names a reserved key of the engine'],
  [/(1 << 0|1 << 1)\b/, 'states the permission bits itself'],
];

test('nothing here knows how a save is made', () => {
  const files = readdirSync(new URL('../src', import.meta.url), { recursive: true, encoding: 'utf8' }).filter(name => /\.(ts|mjs|js)$/.test(name));
  assert.ok(files.length > 15);
  for (const name of files) {
    const source = readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');
    for (const [pattern, what] of FORBIDDEN) {
      const line = source.split('\n').findIndex(each => pattern.test(each));
      assert.equal(line, -1, `src/${name}:${line + 1} ${what}`);
    }
  }
});

test('the engine comes from the Frontend\'s package, and Yjs only through it', () => {
  const { dependencies } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
  assert.match(dependencies['@naucto/engine']!, /^file:vendor\/naucto-engine-.*\.tgz$/);
  assert.equal('yjs' in dependencies, false);
});
