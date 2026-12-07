import assert from 'node:assert/strict';
import test from 'node:test';

import { getCheckinContext } from './checkin-context';
import { ShowWindowCache } from './show-window-lookup';

const GOOD = {
  startDate: new Date('2027-09-23T00:00:00+02:00'),
  endDate: new Date('2027-09-26T23:59:59+02:00'),
};
const TTL_MS = 60_000;
const T0 = new Date('2027-09-24T10:00:00Z');
const T1 = new Date(T0.getTime() + TTL_MS + 1);
const TRAITS = async () => [{ slug: 'day-visitor', requiresDaySelection: true }];

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => undefined;
  try {
    return await run();
  } finally {
    console.error = original;
  }
}

test('cold start, window read throws, traits fine: the door context throws (infra error)', async () => {
  const cache = new ShowWindowCache(async () => {
    throw new Error('sanity down');
  }, TTL_MS);
  await quietly(() =>
    assert.rejects(getCheckinContext(T0, { cache, fetchTraits: TRAITS }), /Show window unavailable/)
  );
});

test('a real "no active show" answer is a context with no window, not an error', async () => {
  const cache = new ShowWindowCache(async () => null, TTL_MS);
  const context = await getCheckinContext(T0, { cache, fetchTraits: TRAITS });
  assert.equal(context.window, null);
});

test('good read then a throwing refresh: the door still gets the good window', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => {
    if (call++ === 0) return GOOD;
    throw new Error('sanity down');
  }, TTL_MS);
  await getCheckinContext(T0, { cache, fetchTraits: TRAITS });
  const context = await quietly(() => getCheckinContext(T1, { cache, fetchTraits: TRAITS }));
  assert.equal(context.window, GOOD);
});

test('the throw clears once the source answers again', async () => {
  let call = 0;
  const cache = new ShowWindowCache(async () => {
    if (call++ === 0) throw new Error('sanity down');
    return GOOD;
  }, TTL_MS);
  await quietly(() => assert.rejects(getCheckinContext(T0, { cache, fetchTraits: TRAITS })));
  const context = await getCheckinContext(T0, { cache, fetchTraits: TRAITS });
  assert.equal(context.window, GOOD);
});
