import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ArtifactStore } from '../src/artifacts.js';
import { ProjectSession } from '../src/session.js';

test('stores and retrieves an artifact by its complete identity', () => {
  const store = new ArtifactStore<{ answer: number }>();
  const value = { answer: 42 };
  const id = store.put('project', 7, 'preview', value);

  assert.match(id, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(store.get('project', 7, id, 'preview'), value);
});

test('rejects stale, inaccessible, unknown, and wrong-kind lookups without exposing the id', () => {
  const store = new ArtifactStore<string>();
  const id = store.put('project', 7, 'preview', 'result');
  for (const args of [
    ['project', 6, id, 'preview'],
    ['other', 7, id, 'preview'],
    ['project', 7, 'unknown', 'preview'],
    ['project', 7, id, 'other'],
  ] as Array<[string, number, string, string]>) {
    assert.throws(() => store.get(...args), error => {
      assert.equal((error as Error).message, 'Artifact unavailable or stale. Please preview it again.');
      assert.equal((error as Error).message.includes(id), false);
      return true;
    });
  }
});

test('expires lazily according to the injected clock', () => {
  let now = 100;
  const store = new ArtifactStore<string>({ ttlMs: 10, now: () => now });
  const id = store.put('project', 1, 'preview', 'result');
  now = 109;
  assert.equal(store.get('project', 1, id, 'preview'), 'result');
  now = 110;
  assert.throws(() => store.get('project', 1, id, 'preview'));
});

test('evicts the oldest entries by count and total payload bytes', () => {
  let now = 0;
  const byCount = new ArtifactStore<string>({ maxEntries: 2, now: () => now++ });
  const first = byCount.put('p', 1, 'x', 'first');
  const second = byCount.put('p', 1, 'x', 'second');
  const third = byCount.put('p', 1, 'x', 'third');
  assert.throws(() => byCount.get('p', 1, first, 'x'));
  assert.equal(byCount.get('p', 1, second, 'x'), 'second');
  assert.equal(byCount.get('p', 1, third, 'x'), 'third');

  const byBytes = new ArtifactStore<Uint8Array>({ maxBytes: 3, now: () => 0 });
  const old = byBytes.put('p', 1, 'x', new Uint8Array([1, 2]));
  const newest = byBytes.put('p', 1, 'x', new Uint8Array([3, 4]));
  assert.throws(() => byBytes.get('p', 1, old, 'x'));
  assert.deepEqual(byBytes.get('p', 1, newest, 'x'), new Uint8Array([3, 4]));
});

test('one busy project evicts its own previews first and oversized results leave the store intact', () => {
  const store = new ArtifactStore<string>({ maxBytes: 8 });
  const quiet = store.put('a', 1, 'patch', 'é');
  const busy = store.put('b', 1, 'patch', 'y');
  const recent = store.put('b', 1, 'patch', 'z');
  assert.throws(() => store.put('b', 1, 'patch', 'éééé'), /byte limit/);
  assert.throws(() => store.get('b', 1, busy, 'patch'));
  assert.equal(store.get('a', 1, quiet, 'patch'), 'é');
  assert.equal(store.get('b', 1, recent, 'patch'), 'z');
});

test('ProjectSession patches are isolated by account, project, and revision', () => {
  const call = async (): Promise<never> => { throw new Error('not used'); };
  const patch = { kind: 'code' as const, fileId: 'main', before: 'old', after: 'new' };
  const accountAProjectA = new ProjectSession(call, () => 'account-a:project-a');
  const accountAProjectB = new ProjectSession(call, () => 'account-a:project-b');
  const accountBProjectA = new ProjectSession(call, () => 'account-b:project-a');

  const id = accountAProjectA.storePatch(12, patch);
  assert.deepEqual(accountAProjectA.resolvePatches(12, [id]), [patch]);
  assert.throws(() => accountAProjectA.resolvePatches(13, [id]), /preview it again/);
  assert.throws(() => accountAProjectB.resolvePatches(12, [id]), /preview it again/);
  assert.throws(() => accountBProjectA.resolvePatches(12, [id]), /preview it again/);
});
