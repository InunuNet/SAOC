import assert from 'node:assert/strict';
import test from 'node:test';

import { CHECKIN_TESTING_CACHE_MS, clearCheckinTestingCache, getCheckinTestingState } from './resolve';
import { isCheckinTestingOn } from './switch';

const T0 = new Date('2026-12-10T09:00:00.000Z');
const ON_DOC = {
  env: 'beta',
  on: true,
  startedAt: new Date('2026-12-10T08:00:00.000Z'),
  endsAt: new Date('2026-12-11T08:00:00.000Z'),
};

function countingReader(doc: Record<string, unknown> | undefined) {
  const calls = { n: 0 };
  return { calls, read: async () => (calls.n++, doc) };
}

test('a stored on period resolves, and two reads within 60 s hit Firestore once', async () => {
  clearCheckinTestingCache('beta');
  const { calls, read } = countingReader(ON_DOC);
  const first = await getCheckinTestingState('beta', T0, read);
  const second = await getCheckinTestingState('beta', new Date(T0.getTime() + 59_000), read);
  assert.equal(isCheckinTestingOn(first, T0), true);
  assert.deepEqual(second, first);
  assert.equal(calls.n, 1);
});

test('a read after 60 s reads again', async () => {
  clearCheckinTestingCache('beta');
  const { calls, read } = countingReader(ON_DOC);
  await getCheckinTestingState('beta', T0, read);
  await getCheckinTestingState('beta', new Date(T0.getTime() + CHECKIN_TESTING_CACHE_MS), read);
  assert.equal(calls.n, 2);
});

test('a failed read means off and is not cached', async () => {
  clearCheckinTestingCache('live');
  let attempts = 0;
  const failing = async () => {
    attempts += 1;
    throw new Error('firestore unavailable');
  };
  assert.equal(await getCheckinTestingState('live', T0, failing), null);
  assert.equal(isCheckinTestingOn(null, T0), false);
  assert.equal(await getCheckinTestingState('live', T0, failing), null);
  assert.equal(attempts, 2);
});

test('environments are cached separately', async () => {
  clearCheckinTestingCache('beta');
  clearCheckinTestingCache('live');
  const beta = countingReader(ON_DOC);
  const live = countingReader(undefined);
  assert.notEqual(await getCheckinTestingState('beta', T0, beta.read), null);
  assert.equal(await getCheckinTestingState('live', T0, live.read), null);
});

test('a missing, off, or malformed document is off', async () => {
  for (const doc of [
    undefined,
    { env: 'local', on: false },
    { env: 'local', on: 'true', startedAt: T0, endsAt: T0 },
    { env: 'local', on: true },
  ]) {
    clearCheckinTestingCache('local');
    assert.equal(await getCheckinTestingState('local', T0, async () => doc), null);
  }
});

test('a document stored for another environment, or none, reads as off', async () => {
  clearCheckinTestingCache('live');
  assert.equal(await getCheckinTestingState('live', T0, async () => ON_DOC), null);
  clearCheckinTestingCache('live');
  const noEnv = { on: true, startedAt: ON_DOC.startedAt, endsAt: ON_DOC.endsAt };
  assert.equal(await getCheckinTestingState('live', T0, async () => noEnv), null);
});

test('Firestore Timestamps are converted to Dates', async () => {
  clearCheckinTestingCache('local');
  const stamp = (d: Date) => ({ toDate: () => d });
  const state = await getCheckinTestingState('local', T0, async () => ({
    env: 'local',
    on: true,
    startedAt: stamp(ON_DOC.startedAt),
    endsAt: stamp(ON_DOC.endsAt),
  }));
  assert.equal(isCheckinTestingOn(state, T0), true);
});
