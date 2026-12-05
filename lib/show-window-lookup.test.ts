import assert from 'node:assert/strict';
import test from 'node:test';

import { ShowWindowCache, resolveShowWindowLookup } from './show-window-lookup';

const GOOD = {
  startDate: new Date('2027-09-23T00:00:00+02:00'),
  endDate: new Date('2027-09-26T23:59:59+02:00'),
};
const TTL_MS = 60_000;
const T0 = new Date('2027-09-24T10:00:00Z');
const T1 = new Date(T0.getTime() + TTL_MS + 1);

test('a genuine null answer ("no active show") replaces the good window', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => (call++ === 0 ? GOOD : null), TTL_MS);
  await cache.ensureFresh(T0);
  await cache.ensureFresh(T1);
  assert.equal(cache.read(T1), null);
});

test('a thrown read after expiry keeps the last good window', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => {
    if (call++ === 0) return GOOD;
    throw new Error('sanity down');
  }, TTL_MS);
  const originalError = console.error;
  console.error = () => undefined;
  try {
    await cache.ensureFresh(T0);
    await cache.ensureFresh(T1);
  } finally {
    console.error = originalError;
  }
  assert.equal(cache.read(T1), GOOD);
});

test('a failed read with no good entry still yields null', async () => {
  const cache = new ShowWindowCache(async () => null, TTL_MS);
  await cache.ensureFresh(T0);
  assert.equal(cache.read(T0), null);
});

test('a good read after a failure replaces the entry', async () => {
  const later = { ...GOOD, endDate: new Date('2027-09-27T23:59:59+02:00') };
  let call = 0;
  const cache = new ShowWindowCache(async () => (call++ === 0 ? null : later), TTL_MS);
  await cache.ensureFresh(T0);
  await cache.ensureFresh(T1);
  assert.equal(cache.read(T1), later);
});

test('a failed refresh with no good entry caches nothing, so the next call retries', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => {
    if (call++ === 0) throw new Error('sanity down');
    return GOOD;
  }, TTL_MS);
  const originalError = console.error;
  console.error = () => undefined;
  try {
    await cache.ensureFresh(T0);
  } finally {
    console.error = originalError;
  }
  assert.equal(cache.read(T0), null);
  await cache.ensureFresh(T0);
  assert.equal(cache.read(T0), GOOD);
});

test('the per-show lookup still returns the good window after a failed refresh', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => {
    if (call++ === 0) return GOOD;
    throw new Error('sanity down');
  }, TTL_MS);
  await resolveShowWindowLookup('show-1', T0, { cache });
  const originalError = console.error;
  console.error = () => undefined;
  try {
    const lookup = await resolveShowWindowLookup('show-1', T1, { cache });
    assert.equal(lookup('show-1'), GOOD);
  } finally {
    console.error = originalError;
  }
});

const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

async function keptAfterFailureAt(now: Date): Promise<unknown> {
  let call = 0;
  const cache = new ShowWindowCache(async () => {
    if (call++ === 0) return GOOD;
    throw new Error('sanity down');
  }, TTL_MS);
  const originalError = console.error;
  console.error = () => undefined;
  try {
    await cache.ensureFresh(T0);
    await cache.ensureFresh(now);
  } finally {
    console.error = originalError;
  }
  return cache.read(now);
}

test('a stored window is still served at exactly 7 days after the last day', async () => {
  const boundary = new Date(GOOD.endDate.getTime() + GRACE_MS);
  assert.equal(await keptAfterFailureAt(boundary), GOOD);
});

test('a stored window stops being served 1 ms past 7 days after the last day', async () => {
  const past = new Date(GOOD.endDate.getTime() + GRACE_MS + 1);
  assert.equal(await keptAfterFailureAt(past), null);
});

test('read() refuses a window past the 7 day cutoff even when its TTL was refreshed just before it', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => {
    if (call++ === 0) return GOOD;
    throw new Error('sanity down');
  }, TTL_MS);
  const originalError = console.error;
  console.error = () => undefined;
  try {
    await cache.ensureFresh(T0);
    // A failed refresh 1 s before the cutoff restarts the TTL and keeps the window.
    const justBefore = new Date(GOOD.endDate.getTime() + GRACE_MS - 1_000);
    await cache.ensureFresh(justBefore);
    assert.equal(cache.read(justBefore), GOOD);
    // 1 ms past the cutoff the TTL is still fresh (1 s old), but the window must not be served.
    const past = new Date(GOOD.endDate.getTime() + GRACE_MS + 1);
    await cache.ensureFresh(past);
    assert.equal(cache.read(past), null);
  } finally {
    console.error = originalError;
  }
});
