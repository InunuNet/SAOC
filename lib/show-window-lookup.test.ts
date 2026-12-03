import assert from 'node:assert/strict';
import test from 'node:test';

import { ShowWindowCache } from './show-window-lookup';

const GOOD = {
  startDate: new Date('2027-09-23T00:00:00+02:00'),
  endDate: new Date('2027-09-26T23:59:59+02:00'),
};
const TTL_MS = 60_000;
const T0 = new Date('2027-09-24T10:00:00Z');
const T1 = new Date(T0.getTime() + TTL_MS + 1);

test('a null read after expiry keeps the last good window served for the next read', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => (call++ === 0 ? GOOD : null), TTL_MS);
  await cache.ensureFresh(T0);
  assert.equal(cache.read(T0), GOOD);
  await cache.ensureFresh(T1);
  assert.equal(cache.read(T1), GOOD);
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
