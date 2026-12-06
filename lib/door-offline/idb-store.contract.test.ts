// DoorLocalStore contract rows, run twice: against the in-memory stand-in and against the real
// IndexedDB store (lib/door-offline/idb-store.ts) on fake-indexeddb. The two must pass the SAME rows.
// A row that passes on the stand-in and fails on the real store is a defect of the real store
// (or of the stand-in); never adapt a row to one backend. Rows after the shared set are
// IndexedDB-only (version upgrade, raw stored bytes, a browser-aborted transaction).
// Everything is read through the public interface; marks are seen through the snapshot that
// recordDecision hands to its plan (interfaces.md "Store interface (binding names)").
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

import { openIndexedDbStore } from './idb-store';
import { MemoryDoorStore } from './memory-store.test-helper';
import { entry, meta, queued, T0, UID, STAMP } from './scanner-test-kit';
import {
  StoreError,
  type DecisionPlan,
  type DecisionSnapshot,
  type DoorLocalStore,
  type PreparedScan,
  type StoreFailureKind,
} from './store';

const K1 = 'a'.repeat(64);
const K2 = 'b'.repeat(64);
const K3 = 'c'.repeat(64);

interface Harness {
  store: DoorLocalStore;
  /** A second instance on the SAME underlying data (a second tab, a reload). */
  second(): DoorLocalStore;
  /** Every write from now on (after `afterWrites` successful ones inside a transaction) fails with `kind`. */
  failWrites(kind: StoreFailureKind, afterWrites?: number): void;
  heal(): void;
}

// ---- memory stand-in ----
function memoryHarness(): Harness {
  const store = new MemoryDoorStore();
  return {
    store,
    second: () => store, // one object is one database
    failWrites: (kind) => {
      store.failWrites = kind;
    },
    heal: () => {
      store.failWrites = null;
    },
  };
}

// ---- real store on fake-indexeddb, with a fault-injecting facade over the factory ----
interface Faults {
  name: string | null;
  after: number;
  abortAfterWrite: boolean;
}

const WRITE_CALLS = new Set<string | symbol>(['put', 'add', 'delete', 'clear']);
const FAILURE_NAME: Record<StoreFailureKind, string> = {
  quota: 'QuotaExceededError',
  unavailable: 'InvalidStateError',
  failed: 'DataError',
};

/**
 * A pass-through proxy over a native IndexedDB object. Native members need the real object as
 * `this`, so every function is bound to it; `wrapMethod` may replace one call, `wrapValue` one property.
 */
function facade<T extends object>(
  target: T,
  wrapMethod: (prop: string | symbol, call: (...args: unknown[]) => unknown) => ((...args: unknown[]) => unknown) | null,
  wrapValue: (prop: string | symbol, value: unknown) => unknown = (_prop, value) => value
): T {
  const proxy = new Proxy(target, {
    get(real, prop) {
      const value: unknown = Reflect.get(real, prop, real);
      if (typeof value !== 'function') return wrapValue(prop, value);
      const call = (...args: unknown[]): unknown => Reflect.apply(value, real, args);
      return wrapMethod(prop, call) ?? call;
    },
    set(real, prop, value) {
      return Reflect.set(real, prop, value, real);
    },
  });
  return proxy;
}

function faultyFactory(real: IDBFactory, faults: Faults): IDBFactory {
  const wrapStore = (store: IDBObjectStore, tx: IDBTransaction, readwrite: boolean): IDBObjectStore =>
    facade(store, (prop, call) => {
      if (!WRITE_CALLS.has(prop) || !readwrite) return null;
      return (...args) => {
        if (faults.name !== null) {
          if (faults.after > 0) faults.after -= 1;
          else throw new DOMException('injected', faults.name);
        }
        const out = call(...args);
        if (faults.abortAfterWrite) tx.abort(); // the browser aborts the transaction (eviction, quota)
        return out;
      };
    });
  const wrapTx = (tx: IDBTransaction, readwrite: boolean): IDBTransaction =>
    facade(tx, (prop, call) =>
      prop === 'objectStore' ? (...args) => wrapStore(call(...args) as IDBObjectStore, tx, readwrite) : null // objectStore returns an IDBObjectStore
    );
  const wrapDb = (db: IDBDatabase): IDBDatabase =>
    facade(db, (prop, call) =>
      prop === 'transaction'
        ? (...args) => wrapTx(call(...args) as IDBTransaction, args[1] === 'readwrite') // transaction returns an IDBTransaction
        : null
    );
  return facade(real, (prop, call) =>
    prop === 'open'
      ? (...args) => {
          const request = call(...args) as IDBOpenDBRequest; // open returns an IDBOpenDBRequest
          return facade(
            request,
            () => null,
            (key, value) => (key === 'result' && isDatabase(value) ? wrapDb(value) : value)
          );
        }
      : null
  );
}

function isDatabase(value: unknown): value is IDBDatabase {
  return typeof value === 'object' && value !== null && 'objectStoreNames' in value && 'transaction' in value;
}

function idbHarness(): Harness & { factory: IDBFactory; faults: Faults } {
  const factory = new IDBFactory();
  const faults: Faults = { name: null, after: 0, abortAfterWrite: false };
  const faulty = faultyFactory(factory, faults);
  return {
    store: openIndexedDbStore(faulty),
    second: () => openIndexedDbStore(factory), // a separate connection to the same database
    failWrites: (kind, afterWrites = 0) => {
      faults.name = FAILURE_NAME[kind];
      faults.after = afterWrites;
    },
    heal: () => {
      faults.name = null;
      faults.abortAfterWrite = false;
    },
    factory,
    faults,
  };
}

// ---- helpers over the public interface only ----
function prepared(k: string, eventId = 'ev-1'): PreparedScan {
  return { eventId, k, scanProof: 'f'.repeat(64), phoneNowMs: T0, sessionUid: UID, version: 'v' };
}

/** What recordDecision's plan sees for key `k`, without writing anything. */
async function peek(store: DoorLocalStore, k: string): Promise<DecisionSnapshot> {
  const seen: { snapshot: DecisionSnapshot | null } = { snapshot: null };
  await store.recordDecision(prepared(k, 'peek'), (snapshot) => {
    seen.snapshot = snapshot;
    return { result: { kind: 'cannot-decide' }, write: null };
  });
  if (seen.snapshot === null) throw new Error('plan was not called');
  return seen.snapshot;
}

function admitPlan(k: string, day: string, eventId: string, lastSeenMs: number | null): DecisionPlan {
  return {
    result: { kind: 'admitted', day, ticketType: 'weekend', firstAdmission: true },
    write: { scan: queued(1, { eventId, k, day }), mark: { k, day }, lastSeenMs },
  };
}

async function expectKind(promise: Promise<unknown>, kind: StoreFailureKind): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof StoreError && error.kind === kind);
}

const FULL = (over = {}) => ({ meta: meta(T0, over), entries: [entry({ k: K1 }), entry({ k: K2 })], full: true, signedOutAtStart: false });

// ---- the shared rows ----
function contractRows(label: string, make: () => Harness): void {
  describe(`DoorLocalStore contract: ${label}`, () => {
    it('a fresh store is empty on every read', async () => {
      const { store } = make();
      assert.deepEqual(await store.readState(), { meta: null, signedOut: false, offlineOffDay: null });
      assert.equal(await store.queueSize(), 0);
      assert.deepEqual(await store.queuedScans(10), []);
      assert.equal(await store.readDeviceId(), null);
    });

    it('the device id round-trips and a second instance sees it', async () => {
      const h = make();
      await h.store.writeDeviceId('dev-1');
      assert.equal(await h.store.readDeviceId(), 'dev-1');
      assert.equal(await h.second().readDeviceId(), 'dev-1');
    });

    it('applyList full stores the header and entries; the header reads back exactly', async () => {
      const { store } = make();
      assert.equal(await store.applyList(FULL()), 'applied');
      const state = await store.readState();
      assert.deepEqual(state.meta, meta(T0));
      assert.equal(state.signedOut, false);
      assert.deepEqual((await peek(store, K1)).entry, entry({ k: K1 }));
      assert.deepEqual((await peek(store, K2)).entry, entry({ k: K2 }));
      assert.equal((await peek(store, K3)).entry, null);
    });

    it('a delta upserts by key and keeps the others; a full list replaces every entry', async () => {
      const { store } = make();
      await store.applyList(FULL());
      await store.applyList({ meta: meta(T0, { cursor: 'c2' }), entries: [entry({ k: K2, s: 'void' }), entry({ k: K3 })], full: false, signedOutAtStart: false });
      assert.equal((await peek(store, K1)).entry?.s, 'paid');
      assert.equal((await peek(store, K2)).entry?.s, 'void');
      assert.notEqual((await peek(store, K3)).entry, null);
      await store.applyList({ meta: meta(T0, { cursor: 'c3' }), entries: [entry({ k: K3 })], full: true, signedOutAtStart: false });
      assert.equal((await peek(store, K1)).entry, null);
      assert.equal((await peek(store, K2)).entry, null);
      assert.notEqual((await peek(store, K3)).entry, null);
    });

    it('test (z) entries are replaced as a whole by every response, never delta-merged', async () => {
      const { store } = make();
      const delta = (entries: ReturnType<typeof entry>[]) =>
        store.applyList({ meta: meta(T0, { cursor: 'cz' }), entries, full: false, signedOutAtStart: false });
      await store.applyList({ ...FULL(), entries: [entry({ k: K1 }), entry({ k: K2, z: true }), entry({ k: K3, z: true })] });
      assert.notEqual((await peek(store, K2)).entry, null, 'a full list stores the test entries');
      await delta([entry({ k: K3, z: true })]); // K2 deleted on the server
      assert.equal((await peek(store, K2)).entry, null, 'a deleted test ticket disappears on the next delta');
      assert.notEqual((await peek(store, K3)).entry, null);
      assert.equal((await peek(store, K1)).entry?.s, 'paid', 'real entries still merge');
      await delta([entry({ k: K3, z: true })]); // testing on again, K2 stays gone
      assert.equal((await peek(store, K2)).entry, null, 'a later testing-on delta does not bring it back');
      await delta([]); // testing off: no header, no z entries
      assert.equal((await peek(store, K3)).entry, null, 'testing off clears every test entry');
      assert.notEqual((await peek(store, K1)).entry, null);
    });

    it('markAdmitted is durable, idempotent and listed sorted per key', async () => {
      const h = make();
      await h.store.markAdmitted(K1, '2027-09-24');
      await h.store.markAdmitted(K1, '2027-09-23');
      await h.store.markAdmitted(K1, '2027-09-23');
      await h.store.markAdmitted(K2, '2027-09-23');
      assert.deepEqual((await peek(h.store, K1)).markedDays, ['2027-09-23', '2027-09-24']);
      assert.deepEqual((await peek(h.second(), K2)).markedDays, ['2027-09-23']);
      assert.deepEqual((await peek(h.store, K3)).markedDays, []);
    });

    it('a full apply prunes marks more than 7 days before its day; a delta never prunes', async () => {
      const { store } = make();
      await store.markAdmitted(K1, '2027-09-15'); // 8 days before the 23rd: goes
      await store.markAdmitted(K1, '2027-09-16'); // exactly 7 days: stays
      await store.markAdmitted(K1, '2027-09-23');
      await store.applyList({ meta: meta(T0), entries: [entry({ k: K1 })], full: false, signedOutAtStart: false });
      assert.deepEqual((await peek(store, K1)).markedDays, ['2027-09-15', '2027-09-16', '2027-09-23']);
      await store.applyList(FULL());
      assert.deepEqual((await peek(store, K1)).markedDays, ['2027-09-16', '2027-09-23']);
    });

    it('setOfflineOffDay only rises', async () => {
      const { store } = make();
      await store.setOfflineOffDay('2027-09-24');
      await store.setOfflineOffDay('2027-09-23');
      assert.equal((await store.readState()).offlineOffDay, '2027-09-24');
      await store.setOfflineOffDay('2027-09-25');
      assert.equal((await store.readState()).offlineOffDay, '2027-09-25');
    });

    it('R1: a full apply with other key parameters on the same day sets offlineOffDay; a delta, another day or the first list does not', async () => {
      const { store } = make();
      await store.applyList(FULL());
      assert.equal((await store.readState()).offlineOffDay, null, 'the first list never turns offline off');
      await store.applyList({ meta: meta(T0, { salt: '11ee11ee00ff00ff', cursor: 'c2' }), entries: [], full: false, signedOutAtStart: false });
      assert.equal((await store.readState()).offlineOffDay, null, 'a delta never does');
      await store.applyList(FULL({ listDay: '2027-09-24', salt: '22dd22dd33cc33cc' }));
      assert.equal((await store.readState()).offlineOffDay, null, 'another day never does');
      await store.applyList(FULL({ listDay: '2027-09-24', salt: '33cc33cc22dd22dd' }));
      assert.equal((await store.readState()).offlineOffDay, '2027-09-24', 'same day, other parameters');
    });

    it('signed out: the list reads as absent, a pull that began signed in writes nothing, a pull that began signed out clears the marker and applies', async () => {
      const { store } = make();
      await store.applyList(FULL());
      await store.setSignedOut();
      assert.deepEqual(await store.readState(), { meta: null, signedOut: true, offlineOffDay: null });
      const late = await store.applyList({ meta: meta(T0, { cursor: 'late' }), entries: [entry({ k: K3 })], full: true, signedOutAtStart: false });
      assert.equal(late, 'signed-out');
      const untouched = await peek(store, K3);
      assert.equal(untouched.signedOut, true);
      assert.equal(untouched.entry, null, 'the late pull wrote no entry');
      assert.equal(untouched.meta?.cursor, 'c1', 'the late pull wrote no header');
      assert.notEqual((await peek(store, K1)).entry, null, 'and cleared nothing');
      assert.equal(await store.applyList({ meta: meta(T0, { cursor: 'fresh' }), entries: [entry({ k: K3 })], full: true, signedOutAtStart: true }), 'applied');
      const state = await store.readState();
      assert.equal(state.signedOut, false);
      assert.equal(state.meta?.cursor, 'fresh');
      assert.notEqual((await peek(store, K3)).entry, null);
    });

    it('wipeList removes the list and entries and keeps the queue, marks, lastParams, offlineOffDay and device id', async () => {
      const { store } = make();
      await store.applyList(FULL());
      await store.writeDeviceId('dev-1');
      await store.setOfflineOffDay('2027-09-22');
      await store.markAdmitted(K1, '2027-09-23');
      await store.recordDecision(prepared(K1), () => admitPlan(K1, '2027-09-23', 'ev-keep', null));
      await store.wipeList();
      assert.equal((await store.readState()).meta, null);
      assert.equal((await peek(store, K1)).entry, null);
      assert.equal(await store.queueSize(), 1, 'the queue stays');
      assert.deepEqual((await peek(store, K1)).markedDays, ['2027-09-23'], 'marks stay');
      assert.equal(await store.readDeviceId(), 'dev-1');
      assert.equal((await store.readState()).offlineOffDay, '2027-09-22');
      // lastParams stayed: a full list of other parameters on the same day still turns offline off
      await store.applyList(FULL({ salt: '11ee11ee00ff00ff' }));
      assert.equal((await store.readState()).offlineOffDay, '2027-09-23');
    });

    it('recordDecision hands the plan the snapshot, writes the queue row, mark and lastSeenMs, and returns the plan result', async () => {
      const h = make();
      await h.store.applyList(FULL());
      await h.store.markAdmitted(K1, '2027-09-22');
      const seen: { snapshot: DecisionSnapshot | null } = { snapshot: null };
      const result = await h.store.recordDecision(prepared(K1, 'ev-1'), (snapshot) => {
        seen.snapshot = snapshot;
        return admitPlan(K1, '2027-09-23', 'ev-1', T0 + 5000);
      });
      assert.deepEqual(result, { kind: 'admitted', day: '2027-09-23', ticketType: 'weekend', firstAdmission: true });
      assert.equal(seen.snapshot?.signedOut, false);
      assert.equal(seen.snapshot?.offlineOffDay, null);
      assert.deepEqual(seen.snapshot?.entry, entry({ k: K1 }));
      assert.deepEqual(seen.snapshot?.markedDays, ['2027-09-22']);
      assert.equal(seen.snapshot?.meta?.uid, UID);
      assert.equal(await h.second().queueSize(), 1);
      assert.deepEqual((await h.second().queuedScans(5)).map((s) => s.eventId), ['ev-1']);
      assert.deepEqual((await peek(h.second(), K1)).markedDays, ['2027-09-22', '2027-09-23']);
      assert.equal((await h.second().readState()).meta?.lastSeenMs, T0 + 5000);
    });

    it('recordDecision with a plan that writes nothing writes nothing', async () => {
      const { store } = make();
      await store.applyList(FULL());
      const result = await store.recordDecision(prepared(K1), () => ({ result: { kind: 'cannot-decide' }, write: null }));
      assert.deepEqual(result, { kind: 'cannot-decide' });
      assert.equal(await store.queueSize(), 0);
      assert.deepEqual((await peek(store, K1)).markedDays, []);
      assert.equal((await store.readState()).meta?.lastSeenMs, T0);
    });

    it('recordDecision never writes list entries', async () => {
      const { store } = make();
      await store.applyList(FULL());
      await store.recordDecision(prepared(K1), () => admitPlan(K1, '2027-09-23', 'ev-1', null));
      assert.deepEqual((await peek(store, K1)).entry, entry({ k: K1 }));
    });

    it('the queue lists oldest first, honours the limit, and removeScans drops only the named ids', async () => {
      const { store } = make();
      await store.applyList(FULL());
      for (const [i, id] of [[3, 'e3'], [1, 'e1'], [2, 'e2']] as const) {
        await store.recordDecision(prepared(K1, id), () => ({
          result: { kind: 'cannot-decide' },
          write: { scan: queued(i, { eventId: id, k: K1 }), mark: null, lastSeenMs: null },
        }));
      }
      assert.deepEqual((await store.queuedScans(10)).map((s) => s.eventId), ['e1', 'e2', 'e3']);
      assert.deepEqual((await store.queuedScans(2)).map((s) => s.eventId), ['e1', 'e2']);
      assert.equal(await store.queueSize(), 3);
      await store.removeScans(['e2', 'not-there']);
      assert.deepEqual((await store.queuedScans(10)).map((s) => s.eventId), ['e1', 'e3']);
      await store.removeScans([]);
      assert.equal(await store.queueSize(), 2);
    });

    it('two scans of one ticket at once: the decision and the write are one transaction, so exactly one admits', async () => {
      const h = make();
      await h.store.applyList(FULL());
      const a = h.store;
      const b = h.second();
      const decide = (id: string) => (snapshot: DecisionSnapshot): DecisionPlan =>
        snapshot.markedDays.length > 0
          ? { result: { kind: 'refused', code: 'already-checked-in' }, write: null }
          : admitPlan(K1, '2027-09-23', id, null);
      const [ra, rb] = await Promise.all([a.recordDecision(prepared(K1, 'x1'), decide('x1')), b.recordDecision(prepared(K1, 'x2'), decide('x2'))]);
      assert.deepEqual([ra.kind, rb.kind].sort(), ['admitted', 'refused']);
      assert.equal(await a.queueSize(), 1);
      assert.deepEqual((await peek(a, K1)).markedDays, ['2027-09-23']);
    });

    for (const kind of ['quota', 'unavailable', 'failed'] as const) {
      it(`${kind}: recordDecision fails with that StoreError kind and leaves nothing written (atomic: queue row, mark and lastSeenMs together)`, async () => {
        const h = make();
        await h.store.applyList(FULL());
        h.failWrites(kind, 1); // the queue row lands inside the transaction, the next write fails
        await expectKind(h.store.recordDecision(prepared(K1), () => admitPlan(K1, '2027-09-23', 'ev-1', T0 + 9000)), kind);
        h.heal();
        assert.equal(await h.store.queueSize(), 0, 'no queue row');
        assert.deepEqual((await peek(h.store, K1)).markedDays, [], 'no mark');
        assert.equal((await h.store.readState()).meta?.lastSeenMs, T0, 'lastSeenMs unchanged');
      });
    }

    it('a failed applyList leaves the previous list whole (header, entries, offlineOffDay, marks)', async () => {
      const h = make();
      await h.store.applyList(FULL());
      await h.store.markAdmitted(K1, '2027-09-15');
      h.failWrites('quota', 2);
      await expectKind(h.store.applyList(FULL({ cursor: 'c9', salt: '11ee11ee00ff00ff' })), 'quota');
      h.heal();
      const state = await h.store.readState();
      assert.equal(state.meta?.cursor, 'c1');
      assert.equal(state.meta?.salt, meta(T0).salt);
      assert.equal(state.offlineOffDay, null);
      assert.notEqual((await peek(h.store, K2)).entry, null, 'the entries were not cleared');
      assert.deepEqual((await peek(h.store, K1)).markedDays, ['2027-09-15'], 'the old mark was not pruned');
    });

    it('every other write rejects with the StoreError kind and changes nothing', async () => {
      const h = make();
      await h.store.applyList(FULL());
      await h.store.recordDecision(prepared(K1), () => admitPlan(K1, '2027-09-23', 'ev-1', null));
      h.failWrites('quota');
      await expectKind(h.store.markAdmitted(K2, '2027-09-23'), 'quota');
      await expectKind(h.store.setOfflineOffDay('2027-09-23'), 'quota');
      await expectKind(h.store.removeScans(['ev-1']), 'quota');
      await expectKind(h.store.writeDeviceId('dev-x'), 'quota');
      await expectKind(h.store.wipeList(), 'quota');
      h.heal();
      assert.deepEqual((await peek(h.store, K2)).markedDays, []);
      assert.equal((await h.store.readState()).offlineOffDay, null);
      assert.equal(await h.store.queueSize(), 1);
      assert.equal(await h.store.readDeviceId(), null);
      assert.notEqual((await h.store.readState()).meta, null);
      assert.notEqual((await peek(h.store, K1)).entry, null);
    });

    it('a store error message names the failure kind only', async () => {
      const h = make();
      h.failWrites('failed');
      await assert.rejects(h.store.writeDeviceId('secret-device'), (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.doesNotMatch(error.message, /secret-device/);
        return true;
      });
    });

    it('a second instance sees what the first committed, and the reverse', async () => {
      const h = make();
      const other = h.second();
      await h.store.applyList(FULL());
      assert.equal((await other.readState()).meta?.uid, UID);
      await other.recordDecision(prepared(K2, 'o1'), () => admitPlan(K2, '2027-09-23', 'o1', null));
      assert.deepEqual((await h.store.queuedScans(5)).map((s) => s.eventId), ['o1']);
      await h.store.setSignedOut();
      assert.equal((await other.readState()).signedOut, true);
      await h.store.removeScans(['o1']);
      assert.equal(await other.queueSize(), 0);
    });
  });
}

contractRows('memory stand-in', memoryHarness);
contractRows('real IndexedDB store on fake-indexeddb', idbHarness);

// ---- rows only the real store has ----
describe('IndexedDB store: what only IndexedDB can do', () => {
  it('opens an empty version-1 database and upgrades it to a working store', async () => {
    const factory = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const old = factory.open('saoc-door-offline', 1); // an earlier build left a database with no object stores
      old.onsuccess = () => {
        old.result.close();
        resolve();
      };
      old.onerror = () => reject(old.error);
    });
    const store = openIndexedDbStore(factory);
    assert.deepEqual(await store.readState(), { meta: null, signedOut: false, offlineOffDay: null });
    await store.applyList(FULL());
    await store.recordDecision(prepared(K1), () => admitPlan(K1, '2027-09-23', 'ev-1', null));
    assert.equal(await store.queueSize(), 1);
    assert.deepEqual((await peek(store, K1)).markedDays, ['2027-09-23']);
  });

  it('upgrading keeps what a version-1 database already held in a store the new version also has', async () => {
    const factory = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const old = factory.open('saoc-door-offline', 1);
      old.onupgradeneeded = () => {
        old.result.createObjectStore('meta').put('dev-old', 'device');
        old.result.createObjectStore('queue', { keyPath: 'eventId' });
      };
      old.onsuccess = () => {
        old.result.close();
        resolve();
      };
      old.onerror = () => reject(old.error);
    });
    const store = openIndexedDbStore(factory);
    assert.equal(await store.readDeviceId(), 'dev-old');
    await store.applyList(FULL()); // entries and marks stores were created by the upgrade
    assert.equal(await store.queueSize(), 0);
  });

  it('bytes that are not a stored list read as no list', async () => {
    const factory = new IDBFactory();
    const store = openIndexedDbStore(factory);
    await store.writeDeviceId('dev-1'); // creates the database
    await new Promise<void>((resolve, reject) => {
      const opening = factory.open('saoc-door-offline');
      opening.onsuccess = () => {
        const tx = opening.result.transaction(['meta'], 'readwrite');
        tx.objectStore('meta').put({ nonsense: true }, 'list');
        tx.oncomplete = () => {
          opening.result.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      opening.onerror = () => reject(opening.error);
    });
    assert.deepEqual(await openIndexedDbStore(factory).readState(), { meta: null, signedOut: false, offlineOffDay: null });
  });

  it('a transaction the browser aborts after its writes is a StoreError and writes nothing', async () => {
    const h = idbHarness();
    await h.store.applyList(FULL());
    h.faults.abortAfterWrite = true;
    await assert.rejects(h.store.recordDecision(prepared(K1), () => admitPlan(K1, '2027-09-23', 'ev-1', T0 + 1000)), (error: unknown) => error instanceof StoreError);
    await assert.rejects(h.store.removeScans(['x']), (error: unknown) => error instanceof StoreError);
    h.heal();
    assert.equal(await h.store.queueSize(), 0);
    assert.deepEqual((await peek(h.store, K1)).markedDays, []);
    assert.equal((await h.store.readState()).meta?.lastSeenMs, T0);
  });

  it('no IndexedDB in the browser is an unavailable StoreError at open time', () => {
    const present = globalThis.indexedDB;
    // @ts-expect-error -- the browser without IndexedDB (private mode, old WebView): the global is absent
    delete globalThis.indexedDB;
    try {
      assert.throws(() => openIndexedDbStore(), (error: unknown) => error instanceof StoreError && error.kind === 'unavailable');
    } finally {
      globalThis.indexedDB = present;
    }
  });

  it('the stored bytes hold no field beyond the interface (no reference, name or e-mail)', async () => {
    const h = idbHarness();
    await h.store.applyList(FULL());
    await h.store.recordDecision(prepared(K1), () => admitPlan(K1, '2027-09-23', 'ev-1', null));
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const opening = h.factory.open('saoc-door-offline');
      opening.onsuccess = () => {
        const db = opening.result;
        const tx = db.transaction([...db.objectStoreNames], 'readonly');
        const out: unknown[] = [];
        for (const name of db.objectStoreNames) {
          const all = tx.objectStore(name).getAll();
          all.onsuccess = () => out.push(all.result);
        }
        tx.oncomplete = () => {
          db.close();
          resolve(out);
        };
        tx.onerror = () => reject(tx.error);
      };
      opening.onerror = () => reject(opening.error);
    });
    const dump = JSON.stringify(rows);
    assert.doesNotMatch(dump, /SAOC-2027|@|booking/i);
    assert.ok(dump.includes(STAMP));
  });
});
