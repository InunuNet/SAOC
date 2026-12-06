/**
 * Door plan F4 manifest store (lib/door-offline/manifest-store.ts): the Firestore adapter itself,
 * which the route tests replace with a ManifestStore fake. Written by the test author, not the dev.
 *
 * Pattern as door-routes.test.ts: the real adapter is transpiled in memory and run in a vm with a
 * small in-memory fake of firebase-admin/firestore (documents with update times, queries that
 * return queued snapshots, batches and per-document updates that honour lastUpdateTime).
 * Run: pnpm exec tsx --test lib/door-offline/manifest-store.test.ts
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import tsc from 'typescript';

const nodeRequire = createRequire(__filename);
const root = path.resolve(__dirname, '../..');

type Json = Record<string, unknown>;

const ALLOWED = new Set([
  'lib/door-offline/manifest-store.ts', 'lib/door-offline/manifest-build.ts',
  'lib/door-offline/door-key.ts', 'lib/door-offline/list-stamp.ts', 'lib/door-offline/manifest-entry.ts',
  'lib/booking-ref-normalize.ts', 'lib/deploy-env.ts', 'lib/checkin-testing/env.ts', 'lib/fixture-route-guard.ts', 'lib/show-days.ts', 'lib/checkin-context.ts', 'lib/checkin-day-policy.ts',
  'lib/checkin-test-ticket-guard.ts', 'lib/tickets-constants.ts', 'sanity/queries.ts',
]);

class FakeTimestamp {
  constructor(readonly ms: number) {}
  toDate(): Date { return new Date(this.ms); }
  toMillis(): number { return this.ms; }
  static fromDate(date: Date): FakeTimestamp { return new FakeTimestamp(date.getTime()); }
}
const SERVER_TIMESTAMP = Object.freeze({ sentinel: 'serverTimestamp' });

interface DocState { data: Json; updateTime: FakeTimestamp }

interface FakeDb {
  docs: Map<string, DocState>; // key: collection/id
  /** Snapshots handed to successive ticket queries, in call order. */
  queue: { readMs: number; docs: { id: string; data: Json; updateTime?: FakeTimestamp }[] }[];
  clock: number;
  /** When set, commit() and update() throw this error (after the precondition checks pass). */
  failWith?: { code: number };
  /** Fails only batch commits / only single updates, to tell the two rethrow sites apart. */
  failBatchWith?: { code: number };
  failSingleWith?: { code: number };
  batchCommits: number;
  singleUpdates: number;
}

function newDb(): FakeDb {
  return { docs: new Map(), queue: [], clock: 2_000_000_000_000, batchCommits: 0, singleUpdates: 0 };
}

function firestoreError(code: number): Error {
  return Object.assign(new Error(`firestore ${code}`), { code });
}

function stubFor(db: FakeDb): Json {
  const resolve = (data: Json): Json =>
    Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v === SERVER_TIMESTAMP ? new FakeTimestamp(db.clock) : v]));
  const refOf = (collection: string, id: string): Json => ({
    id,
    key: `${collection}/${id}`,
    get: async () => {
      const state = db.docs.get(`${collection}/${id}`);
      return { exists: state !== undefined, data: () => state?.data, updateTime: state?.updateTime, readTime: new FakeTimestamp(db.clock) };
    },
    update: async (data: Json, pre?: { lastUpdateTime: FakeTimestamp }) => {
      db.singleUpdates += 1;
      if (db.failSingleWith) throw firestoreError(db.failSingleWith.code);
      applyUpdate(`${collection}/${id}`, data, pre);
    },
  });
  function applyUpdate(key: string, data: Json, pre?: { lastUpdateTime: FakeTimestamp }): void {
    const state = db.docs.get(key);
    if (state === undefined) throw firestoreError(5);
    if (pre && pre.lastUpdateTime.ms !== state.updateTime.ms) throw firestoreError(9);
    if (db.failWith) throw firestoreError(db.failWith.code);
    db.clock += 1;
    state.data = { ...state.data, ...resolve(data) };
    state.updateTime = new FakeTimestamp(db.clock);
  }
  const query = (): Json => ({
    where: () => query(),
    get: async () => {
      const next = db.queue.shift();
      assert.ok(next, 'a ticket query ran with no queued snapshot');
      return {
        readTime: new FakeTimestamp(next.readMs),
        docs: next.docs.map((d) => ({ id: d.id, data: () => d.data, updateTime: d.updateTime })),
      };
    },
  });
  const dbApi = {
    collection: (name: string): Json => ({
      doc: (id: string) => refOf(name, id),
      ...query(),
    }),
    batch: () => {
      const ops: { key: string; data: Json; pre?: { lastUpdateTime: FakeTimestamp } }[] = [];
      return {
        update: (ref: { key: string }, data: Json, pre?: { lastUpdateTime: FakeTimestamp }) => { ops.push({ key: ref.key, data, pre }); },
        commit: async () => {
          db.batchCommits += 1;
          // Atomic: every precondition is checked before anything is applied.
          for (const op of ops) {
            const state = db.docs.get(op.key);
            if (state === undefined) throw firestoreError(5);
            if (op.pre && op.pre.lastUpdateTime.ms !== state.updateTime.ms) throw firestoreError(9);
          }
          if (db.failBatchWith) throw firestoreError(db.failBatchWith.code);
          if (db.failWith) throw firestoreError(db.failWith.code);
          for (const op of ops) applyUpdate(op.key, op.data, op.pre);
        },
      };
    },
    runTransaction: async () => { throw new Error('not used by these rows'); },
  };
  return {
    'firebase-admin/firestore': {
      getFirestore: () => dbApi, Timestamp: FakeTimestamp, FieldValue: { serverTimestamp: () => SERVER_TIMESTAMP },
    },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    'node:crypto': nodeRequire('node:crypto'),
  };
}

function load(db: FakeDb, entry = 'lib/door-offline/manifest-store.ts'): Json {
  const stubs = stubFor(db);
  const cache = new Map<string, { exports: Json }>();
  function loadModule(relative: string): Json {
    assert.ok(ALLOWED.has(relative), `Unapproved module: ${relative}`);
    const hit = cache.get(relative);
    if (hit) return hit.exports;
    const loaded = { exports: {} as Json };
    cache.set(relative, loaded);
    const source = readFileSync(path.join(root, relative), 'utf8');
    const code = tsc.transpileModule(source, { compilerOptions: { module: tsc.ModuleKind.CommonJS, target: tsc.ScriptTarget.ES2022 } }).outputText;
    const resolve = (name: string): unknown => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      let target = name.startsWith('@/') ? name.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!/\.tsx?$/.test(target)) target += '.ts';
      return loadModule(target);
    };
    vm.runInNewContext(code, {
      module: loaded, exports: loaded.exports, require: resolve, console: { log() {}, info() {}, debug() {}, warn() {}, error() {} },
      Date, process: { env: { NODE_ENV: 'test', K_SERVICE: 'hosted-harness' } }, URL, TextEncoder, Uint8Array, Buffer, crypto: globalThis.crypto,
    }, { filename: relative, timeout: 20_000 });
    return loaded.exports;
  }
  return loadModule(entry);
}

interface Store {
  readDelta(showId: string, cursor: Date, purchasedAfter: Date): Promise<{ readTime: Date; tickets: { id: string; updateTime?: FakeTimestamp; data: Json }[] }>;
  saveDoorKeys(updates: Json[], options?: { showId?: string; report?: { skipped: number; rekeyed?: Record<string, string> } }): Promise<void>;
}

function storeFor(db: FakeDb): Store {
  const exports = load(db) as { createFirestoreManifestStore: () => Store };
  return exports.createFirestoreManifestStore();
}

const SHOW = 'nat-2027';
const T0 = 2_000_000_000_000;
const ticketData = (extra: Json = {}): Json => ({
  bookingRef: 'SAOC-AAAA-0001', showId: SHOW, ticketType: 'weekend', status: 'paid', chosenDay: null, checkIns: {}, ...extra,
});
const at = (offset: number): FakeTimestamp => new FakeTimestamp(T0 + offset);

describe('F4 store: delta merge keeps the fresher snapshot (finding 1)', () => {
  const read = async (db: FakeDb): Promise<Json> => {
    const result = await storeFor(db).readDelta(SHOW, new Date(T0), new Date(T0 - 120_000));
    assert.equal(result.tickets.length, 1, 'one ticket however many queries returned it');
    return result.tickets[0]?.data as Json;
  };
  const stale = (): Json => ticketData();
  const fresh = (): Json => ticketData({ status: 'checked-in', checkIns: { '2027-09-24': new FakeTimestamp(T0 + 5) }, checkedInAt: new FakeTimestamp(T0 + 5) });

  test('S1a: the doorUpdatedAt query holds the fresh copy and the purchasedAt query, read last, the stale one: fresh wins', async () => {
    const db = newDb();
    db.queue = [
      { readMs: T0 + 10, docs: [{ id: 't1', data: fresh(), updateTime: at(5) }] },
      { readMs: T0 + 20, docs: [{ id: 't1', data: stale(), updateTime: at(1) }] },
    ];
    const data = await read(db);
    assert.equal(data['status'], 'checked-in');
    assert.deepEqual(Object.keys(data['checkIns'] as Json), ['2027-09-24']);
  });

  test('S1b: the fresh copy arrives in the later query: fresh wins as well', async () => {
    const db = newDb();
    db.queue = [
      { readMs: T0 + 10, docs: [{ id: 't1', data: stale(), updateTime: at(1) }] },
      { readMs: T0 + 20, docs: [{ id: 't1', data: fresh(), updateTime: at(5) }] },
    ];
    assert.equal((await read(db))['status'], 'checked-in');
  });

  test('S1c: no updateTime on either: the copy from the later query read time wins', async () => {
    const db = newDb();
    db.queue = [
      { readMs: T0 + 30, docs: [{ id: 't1', data: fresh() }] }, // first query, but read last
      { readMs: T0 + 10, docs: [{ id: 't1', data: stale() }] },
    ];
    assert.equal((await read(db))['status'], 'checked-in', 'read time 30 beats read time 10 whichever query returned it');
  });

  test('S1d: updateTime missing on only one: the later query read time decides', async () => {
    const db = newDb();
    db.queue = [
      { readMs: T0 + 10, docs: [{ id: 't1', data: fresh(), updateTime: at(5) }] },
      { readMs: T0 + 20, docs: [{ id: 't1', data: stale() }] },
    ];
    assert.equal((await read(db))['status'], 'paid');
  });

  test('S1e: equal update times: the later query read time decides', async () => {
    const db = newDb();
    db.queue = [
      { readMs: T0 + 10, docs: [{ id: 't1', data: stale(), updateTime: at(5) }] },
      { readMs: T0 + 20, docs: [{ id: 't1', data: fresh(), updateTime: at(5) }] },
    ];
    assert.equal((await read(db))['status'], 'checked-in');
  });
});

describe('F4 store: saveDoorKeys guards (finding 2)', () => {
  const SALT = '5'.repeat(32);
  const OTHER = 'a'.repeat(32);
  const paramsOf = (salt: string): string => {
    const build = load(newDb(), 'lib/door-offline/manifest-build.ts');
    return (build['doorKeyParamsOf'] as (c: { salt: string; iterations: number }) => string)({ salt, iterations: 10_000 });
  };

  function seedDb(): FakeDb {
    const db = newDb();
    db.docs.set(`doorConfig/${SHOW}`, { data: { salt: SALT, iterations: 10_000 }, updateTime: at(0) });
    for (const id of ['t1', 't2', 't3']) db.docs.set(`tickets/${id}`, { data: ticketData(), updateTime: at(1) });
    return db;
  }
  const update = (id: string, salt: string, updateTime: FakeTimestamp | undefined): Json => ({
    id, doorKey: `key-${id}`, doorKeyParams: paramsOf(salt), ...(updateTime ? { updateTime } : {}),
  });
  const keyOf = (db: FakeDb, id: string): unknown => db.docs.get(`tickets/${id}`)?.data['doorKey'];

  test('S2a: a ticket changed since it was read (stale updateTime, a reconciliationAlertedAt-style write) is re-read and its key written on the retry; nothing is skipped', async () => {
    const db = seedDb();
    db.docs.get('tickets/t2')!.updateTime = at(9); // changed after the read at updateTime 1
    const report = { skipped: 0 };
    await storeFor(db).saveDoorKeys([update('t1', SALT, at(1)), update('t2', SALT, at(1)), update('t3', SALT, at(1))], { showId: SHOW, report });
    assert.equal(report.skipped, 0);
    assert.equal(keyOf(db, 't1'), 'key-t1');
    assert.equal(keyOf(db, 't2'), 'key-t2', 'the retry wrote the key');
    assert.equal(keyOf(db, 't3'), 'key-t3');
    assert.ok(db.singleUpdates >= 4, 'per-ticket writes plus one retry');
  });

  test('S2a2: a ticket that changes again during the retry is counted as skipped, not retried a second time', async () => {
    const db = seedDb();
    db.docs.get('tickets/t2')!.updateTime = at(9);
    const original = db.docs.get('tickets/t2')!;
    // Every read of the ticket bumps its version, so the retry's precondition is stale again.
    Object.defineProperty(original, 'updateTime', {
      get: (() => { let n = 100; return () => at(n++); })(),
      set: () => undefined,
    });
    const report = { skipped: 0 };
    await storeFor(db).saveDoorKeys([update('t2', SALT, at(1))], { showId: SHOW, report });
    assert.equal(report.skipped, 1);
    assert.equal(keyOf(db, 't2'), undefined);
  });

  test('S2g: the booking reference changed between the read and the retry: the key is derived again from the new reference and reported', async () => {
    const db = seedDb();
    const doc = db.docs.get('tickets/t2')!;
    doc.updateTime = at(9);
    doc.data['bookingRef'] = 'SAOC-2027-BBBBBBBBBBBB';
    const derive = (load(newDb(), 'lib/door-offline/manifest-build.ts') as { deriveTicketKey: (r: string, s: string, i: number) => Promise<string> }).deriveTicketKey;
    const expected = await derive('SAOC-2027-BBBBBBBBBBBB', SALT, 10_000);
    const report = { skipped: 0, rekeyed: {} as Record<string, string> };
    await storeFor(db).saveDoorKeys([{ ...update('t2', SALT, at(1)), bookingRef: 'SAOC-2027-AAAAAAAAAAAA' }], { showId: SHOW, report });
    assert.equal(report.skipped, 0);
    assert.equal(keyOf(db, 't2'), expected, 'the key matches the new reference, not the one read earlier');
    assert.deepEqual(report.rekeyed, { t2: expected });
  });

  test('S2b: no ticket changed: one batch, nothing skipped, doorUpdatedAt stamped', async () => {
    const db = seedDb();
    const report = { skipped: 0 };
    await storeFor(db).saveDoorKeys([update('t1', SALT, at(1)), update('t2', SALT, at(1))], { showId: SHOW, report });
    assert.equal(report.skipped, 0);
    assert.equal(db.batchCommits, 1);
    assert.equal(db.singleUpdates, 0);
    assert.ok(db.docs.get('tickets/t1')?.data['doorUpdatedAt'] instanceof FakeTimestamp);
  });

  test('S2c: the config changed after the keys were derived: those updates are skipped and counted, nothing is written', async () => {
    const db = seedDb();
    db.docs.get(`doorConfig/${SHOW}`)!.data = { salt: OTHER, iterations: 10_000 };
    const report = { skipped: 0 };
    await storeFor(db).saveDoorKeys([update('t1', SALT, at(1)), update('t2', SALT, at(1))], { showId: SHOW, report });
    assert.equal(report.skipped, 2);
    assert.equal(db.batchCommits, 0);
    assert.equal(keyOf(db, 't1'), undefined);
    assert.equal(keyOf(db, 't2'), undefined);
  });

  test('S2d: an error that is not FAILED_PRECONDITION is rethrown, not swallowed as a skip', async () => {
    const db = seedDb();
    db.failWith = { code: 14 };
    const report = { skipped: 0 };
    await assert.rejects(
      storeFor(db).saveDoorKeys([update('t1', SALT, at(1))], { showId: SHOW, report }),
      (error: unknown) => (error as { code?: number }).code === 14,
    );
    assert.equal(report.skipped, 0);
  });

  test('S2e: a batch-level error that is not FAILED_PRECONDITION is rethrown without falling back to per-ticket writes', async () => {
    const db = seedDb();
    db.failBatchWith = { code: 14 };
    await assert.rejects(
      storeFor(db).saveDoorKeys([update('t1', SALT, at(1))], { showId: SHOW, report: { skipped: 0 } }),
      (error: unknown) => (error as { code?: number }).code === 14,
    );
    assert.equal(db.singleUpdates, 0, 'no per-ticket retry after a non-precondition batch failure');
  });

  test('S2f: during the per-ticket fallback, a non-FAILED_PRECONDITION error is rethrown, not counted as a skip', async () => {
    const db = seedDb();
    db.docs.get('tickets/t1')!.updateTime = at(9); // forces the batch to fail with code 9
    db.failSingleWith = { code: 14 };
    const report = { skipped: 0 };
    await assert.rejects(
      storeFor(db).saveDoorKeys([update('t1', SALT, at(1))], { showId: SHOW, report }),
      (error: unknown) => (error as { code?: number }).code === 14,
    );
    assert.equal(report.skipped, 0);
  });
});
