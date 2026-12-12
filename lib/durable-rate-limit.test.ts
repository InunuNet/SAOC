import assert from 'node:assert/strict';
import test from 'node:test';

import {
  consumeDurableRateLimit,
  createFirestoreCounterStore,
  RATE_LIMIT_WINDOWS_COLLECTION,
  releaseDurableRateLimit,
  windowDocId,
  type WindowCounterStore,
} from './durable-rate-limit';
import { consumeRateLimit } from './newsletter-rate-limit';
import { createAttemptStore } from './newsletter-rate-store';

const HOUR_MS = 3_600_000;
const MAX = 5;
const T0 = new Date('2026-12-08T10:00:00.000Z');

/** In-memory stand-in for Firestore: shared docs, serialised transactions, write counter. */
function fakeDb() {
  const docs = new Map<string, Record<string, unknown>>();
  const counters = { writes: 0, collections: new Set<string>() };
  const db = {
    collection(name: string) {
      counters.collections.add(name);
      return {
        doc: (id: string) => ({
          id,
          get: async () => {
            const data = docs.get(id);
            return { exists: data !== undefined, data: () => data };
          },
        }),
      };
    },
    async runTransaction<T>(
      fn: (tx: {
        get(ref: object): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
        set(ref: object, data: Record<string, unknown>): unknown;
        update(ref: object, data: Record<string, unknown>): unknown;
      }) => Promise<T>,
    ): Promise<T> {
      return fn({
        get: async (ref) => {
          const data = docs.get((ref as { id: string }).id);
          return { exists: data !== undefined, data: () => data };
        },
        set: (ref, data) => {
          counters.writes += 1;
          docs.set((ref as { id: string }).id, data);
        },
        update: (ref, data) => {
          counters.writes += 1;
          const id = (ref as { id: string }).id;
          docs.set(id, { ...docs.get(id), ...data });
        },
      });
    },
  };
  return { db, docs, counters };
}

function instanceOver(db: ReturnType<typeof fakeDb>['db']): WindowCounterStore {
  return createFirestoreCounterStore(async () => db);
}

function attempt(store: WindowCounterStore, now: Date, key = '203.0.113.7') {
  return consumeDurableRateLimit(
    { scope: 'contact', key, maxAttempts: MAX, windowMs: HOUR_MS, now },
    { store, secret: 'test-secret' },
  );
}

test('limit holds across two instances sharing one store', async () => {
  const { db } = fakeDb();
  const a = instanceOver(db);
  const b = instanceOver(db);
  const states: string[] = [];
  for (let i = 0; i < 4; i++) states.push((await attempt(a, T0)).state);
  for (let i = 0; i < 4; i++) states.push((await attempt(b, T0)).state);
  // 5 allowed in total across both instances, the other 3 denied (per-instance would allow 8).
  assert.deepEqual(states, [
    'allowed', 'allowed', 'allowed', 'allowed',
    'allowed', 'denied', 'denied', 'denied',
  ]);
});

test('different keys have independent counters', async () => {
  const { db } = fakeDb();
  const store = instanceOver(db);
  for (let i = 0; i < MAX; i++) await attempt(store, T0, '198.51.100.1');
  assert.equal((await attempt(store, T0, '198.51.100.1')).state, 'denied');
  assert.equal((await attempt(store, T0, '198.51.100.2')).state, 'allowed');
});

test('a new window resets the count', async () => {
  const { db } = fakeDb();
  const store = instanceOver(db);
  for (let i = 0; i < MAX; i++) await attempt(store, T0);
  assert.equal((await attempt(store, T0)).state, 'denied');
  const nextWindow = new Date(T0.getTime() + HOUR_MS);
  assert.equal((await attempt(store, nextWindow)).state, 'allowed');
});

test('denied carries retryAfter to the window end, and writes nothing', async () => {
  const { db, counters } = fakeDb();
  const store = instanceOver(db);
  const mid = new Date(T0.getTime() + 600_000);
  for (let i = 0; i < MAX; i++) await attempt(store, mid);
  const writesAtCap = counters.writes;
  const denied = await attempt(store, mid);
  assert.deepEqual(denied, { state: 'denied', retryAfterSeconds: 3000 });
  assert.equal(counters.writes, writesAtCap);
  assert.equal(writesAtCap, MAX, 'exactly one write per allowed request');
});

test('document shape: collection, no raw key, expiresAt at window end, no undefined', async () => {
  const { db, docs, counters } = fakeDb();
  await attempt(instanceOver(db), T0);
  assert.deepEqual([...counters.collections], [RATE_LIMIT_WINDOWS_COLLECTION]);
  const [[id, doc]] = [...docs.entries()];
  assert.ok(!id.includes('203.0.113.7'));
  assert.equal(id, windowDocId('test-secret', 'contact', '203.0.113.7', Math.floor(T0.getTime() / HOUR_MS)));
  assert.equal(doc.count, 1);
  assert.equal((doc.expiresAt as Date).getTime(), Math.floor(T0.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS);
  assert.ok(Object.values(doc).every((value) => value !== undefined));
});

test('store error returns unavailable instead of throwing', async () => {
  const broken: WindowCounterStore = {
    consume: async () => {
      throw new Error('firestore down');
    },
  };
  const quiet = console.warn;
  console.warn = () => undefined;
  try {
    assert.deepEqual(await attempt(broken, T0), { state: 'unavailable' });
  } finally {
    console.warn = quiet;
  }
});

test('a hung store returns unavailable after the timeout', async () => {
  const hung: WindowCounterStore = { consume: () => new Promise<boolean>(() => undefined) };
  const quiet = console.warn;
  console.warn = () => undefined;
  try {
    const decision = await consumeDurableRateLimit(
      { scope: 'contact', key: 'k', maxAttempts: MAX, windowMs: HOUR_MS, now: T0 },
      { store: hung, secret: 'test-secret', timeoutMs: 20 },
    );
    assert.deepEqual(decision, { state: 'unavailable' });
  } finally {
    console.warn = quiet;
  }
});

test('on unavailable the route falls through to the in-memory limiter, which still caps', async () => {
  const broken: WindowCounterStore = {
    consume: async () => {
      throw new Error('firestore down');
    },
  };
  const memory = createAttemptStore(HOUR_MS);
  const quiet = console.warn;
  console.warn = () => undefined;
  const outcomes: boolean[] = [];
  try {
    for (let i = 0; i < MAX + 2; i++) {
      const durable = await attempt(broken, T0);
      // Same composition as the routes: only a `denied` durable decision short-circuits.
      assert.equal(durable.state, 'unavailable');
      outcomes.push(
        consumeRateLimit({ now: T0, ...memory }, 'contact:k', MAX, HOUR_MS).allowed,
      );
    }
  } finally {
    console.warn = quiet;
  }
  assert.deepEqual(outcomes, [true, true, true, true, true, false, false]);
});

const RELEASE_INPUT = { scope: 'vendor-code-fail-ip', key: '203.0.113.9', maxAttempts: 2, windowMs: HOUR_MS, now: T0 };

test('release gives one slot back, so a refunded attempt does not count toward the cap', async () => {
  const { db } = fakeDb();
  const deps = { store: instanceOver(db), secret: 'test-secret' };
  assert.equal((await consumeDurableRateLimit(RELEASE_INPUT, deps)).state, 'allowed');
  assert.equal((await consumeDurableRateLimit(RELEASE_INPUT, deps)).state, 'allowed');
  assert.equal((await consumeDurableRateLimit(RELEASE_INPUT, deps)).state, 'denied');
  await releaseDurableRateLimit(RELEASE_INPUT, deps);
  assert.equal((await consumeDurableRateLimit(RELEASE_INPUT, deps)).state, 'allowed');
  assert.equal((await consumeDurableRateLimit(RELEASE_INPUT, deps)).state, 'denied');
});

test('release never takes the count below zero and ignores an absent window', async () => {
  const { db, docs } = fakeDb();
  const deps = { store: instanceOver(db), secret: 'test-secret' };
  await releaseDurableRateLimit(RELEASE_INPUT, deps);
  assert.equal(docs.size, 0);
  await consumeDurableRateLimit(RELEASE_INPUT, deps);
  await releaseDurableRateLimit(RELEASE_INPUT, deps);
  await releaseDurableRateLimit(RELEASE_INPUT, deps);
  const [stored] = [...docs.values()];
  assert.equal(stored?.count, 0);
});

test('release fails quietly when the store errors or has no release', async () => {
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    const failing: WindowCounterStore = {
      consume: async () => true,
      release: async () => {
        throw new Error('boom');
      },
    };
    await releaseDurableRateLimit(RELEASE_INPUT, { store: failing, secret: 's' });
    await releaseDurableRateLimit(RELEASE_INPUT, { store: { consume: async () => true }, secret: 's' });
  } finally {
    console.warn = warn;
  }
});
