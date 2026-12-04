// Independent QA for the offline door scanner (offline-door-checkin F7). Written without reading the
// dev's own test: it drives the controller, the sync halves and the scan through their public
// interfaces with an in-memory store, a fake clock, a fake timer queue and a fake fetch.
//
// LIMIT: the real IndexedDB backend (idb-store.ts) cannot run here (no fake IndexedDB, no browser
// allowed). Everything below runs against MemoryDoorStore, which implements the same interface;
// transaction atomicity of the real backend is NOT proven by this file.
//
// Tests marked `todo` are EXPECTED RED: they pin a defect found by review. node:test reports them as
// todo and does not fail the run; when the defect is fixed, drop the flag.
import assert from 'node:assert/strict';
import { createHmac, pbkdf2Sync } from 'node:crypto';
import { describe, it, mock } from 'node:test';

import { bannerResultFor } from '../../components/admin/doorOfflineResult';
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import { DoorController, type ControllerDeps } from './controller';
import type { OfflineEntry } from './decide';
import { MemoryDoorStore } from './memory-store.test-helper';
import { scanOffline, type OfflineScanResult } from './offline-scan';
import { scanDigest } from './scan-digest';
import { wipeDoorPhoneOnSignOut } from './sign-out';
import { listVersion, StoreError, type DoorLocalStore, type QueuedScan, type StoredListMeta } from './store';
import { BATCH_PATH, MANIFEST_PATH, pullList, uploadQueue } from './sync';

const REF = 'SAOC-2027-ABCDEFGHJKMN';
const REF_TAIL = 'ABCDEFGHJKMN';
const SALT = '00ff00ff11ee11ee';
const ITER = 1;
const UID = 'uid-a';
const STAMP = `v1.1.${'a'.repeat(64)}`;
const T0 = Date.parse('2027-09-23T08:00:00.000Z');
const HOUR = 3_600_000;
const WINDOW = { startDate: '2027-09-22T22:00:00.000Z', endDate: '2027-09-26T21:00:00.000Z' };
const QUEUE_FIELDS = ['clockOffsetMs', 'day', 'deviceScannedAt', 'eventId', 'k', 'listStamp', 'outcome', 'scanProof', 'scannedByUid'];

// ---- independent crypto (node:crypto, not the code under test) ----
function independent(ref: string, eventId: string) {
  const normalised = normalizeManualBookingRef(ref);
  const bytes = pbkdf2Sync(normalised, Buffer.from(SALT, 'hex'), ITER, 64, 'sha256');
  const k = bytes.subarray(0, 32).toString('hex');
  const scanKey = bytes.subarray(32);
  const proof = createHmac('sha256', scanKey).update(`door-scan/v1|${eventId}|${k}`).digest('hex');
  return { k, proof };
}

const KEY = independent(REF, 'x').k;

function entry(over: Partial<OfflineEntry> = {}): OfflineEntry {
  return { k: KEY, t: 'weekend', s: 'paid', d: null, c: [], x: false, ...over };
}

function meta(syncAtMs: number, over: Partial<StoredListMeta> = {}): StoredListMeta {
  return {
    showId: 'show-1',
    salt: SALT,
    iterations: ITER,
    window: WINDOW,
    daySelectionTypes: ['day-visitor'],
    excludedDaysByType: { weekend: [] },
    testing: null,
    liveMode: true,
    grantExpiresAt: new Date(syncAtMs + 6 * HOUR).toISOString(),
    uid: UID,
    cursor: 'c1',
    listStamp: STAMP,
    complete: true,
    pending: 0,
    listDay: '2027-09-23',
    lastSyncServerAt: new Date(syncAtMs).toISOString(),
    clockOffsetMs: 0,
    ...over,
  };
}

async function seeded(entries: OfflineEntry[], syncAtMs = T0, over: Partial<StoredListMeta> = {}) {
  const store = new MemoryDoorStore();
  await store.applyList(meta(syncAtMs, over), entries, true);
  return store;
}

let eventCounter = 0;
function scan(store: MemoryDoorStore, nowMs: number, ref = REF, eventId = `ev-${(eventCounter += 1)}`) {
  return scanOffline({ store, rawScan: ref, eventId, phoneNowMs: nowMs, sessionUid: UID });
}

function queued(i: number, over: Partial<QueuedScan> = {}): QueuedScan {
  return {
    eventId: `q-${String(i).padStart(4, '0')}`,
    k: KEY,
    outcome: 'admit',
    day: '2027-09-23',
    deviceScannedAt: new Date(T0 + i * 1000).toISOString(),
    clockOffsetMs: 0,
    scannedByUid: UID,
    listStamp: STAMP,
    scanProof: 'b'.repeat(64),
    ...over,
  };
}

// ---- fake network ----
interface Seen {
  url: string;
  method: string;
  body: string;
}
type Handler = (url: string, init: RequestInit, seen: Seen[]) => Promise<Response> | Response;

function fakeFetch(handler: Handler): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    seen.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : '' });
    return handler(url, init, seen);
  };
  return { fetchImpl, seen };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function manifest(nowMs: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'door-manifest/v1',
    full: true,
    showId: 'show-1',
    serverNow: new Date(nowMs).toISOString(),
    cursor: 'c2',
    salt: SALT,
    iterations: ITER,
    window: WINDOW,
    daySelectionTypes: ['day-visitor'],
    excludedDaysByType: { weekend: [] },
    testing: null,
    liveMode: true,
    grantExpiresAt: new Date(nowMs + 6 * HOUR).toISOString(),
    uid: UID,
    complete: true,
    pending: 0,
    listStamp: STAMP,
    entries: [entry()],
    ...over,
  };
}

function abortable(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });
}

const settle = async (turns = 12) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

// ---- fake timers + controller ----
class FakeTimers {
  now = T0;
  private nextId = 1;
  readonly live = new Map<number, { at: number; ms: number; fn: () => void }>();
  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.nextId;
    this.nextId += 1;
    this.live.set(id, { at: this.now + ms, ms, fn });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.live.delete(handle as number); // handle came from setTimer above
  };
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      for (const [id, t] of this.live) if (t.at <= target && (nextId === null || t.at < (this.live.get(nextId)?.at ?? Infinity))) nextId = id;
      if (nextId === null) break;
      const timer = this.live.get(nextId);
      this.live.delete(nextId);
      if (timer === undefined) break;
      this.now = Math.max(this.now, timer.at);
      timer.fn();
      await settle(6);
    }
    this.now = target;
  }
}

function controllerFor(store: MemoryDoorStore, timers: FakeTimers, fetchImpl: typeof fetch, uid = UID) {
  let id = 0;
  const deps: ControllerDeps = {
    store,
    fetchImpl,
    now: () => timers.now,
    sessionUid: uid,
    newId: () => `id-${(id += 1)}`,
    monotonic: () => timers.now - T0,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    requestPersistence: async () => true,
  };
  return new DoorController(deps);
}

/** A server that answers full (no `since`) or delta manifests, acks every batch, refuses nothing. */
function healthyServer(timers: FakeTimers): Handler {
  return (url, init) => {
    if (url.startsWith(MANIFEST_PATH)) return json(manifest(timers.now, { full: !url.includes('since='), entries: url.includes('since=') ? [] : [entry()] }));
    if (url === BATCH_PATH) {
      const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events;
      return json({ results: events.map((e) => ({ eventId: e.eventId, recorded: true, conflict: null })) });
    }
    return json({ success: true });
  };
}

// =====================================================================================
describe('privacy: nothing identifying is stored, sent, logged or thrown', () => {
  it('store dump, queue rows, result objects and console hold no reference', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) mock.method(console, level, (...args: unknown[]) => void logged.push(args));
    try {
      const store = await seeded([entry({ t: 'day-visitor', d: '2027-09-23' }), entry({ k: 'f'.repeat(64), s: 'void' })]);
      const admitted = await scan(store, T0, REF.toLowerCase());
      const refused = await scan(store, T0 + 1000, REF);
      const full = await seeded([entry()]);
      full.failWrites = 'quota';
      const failed = await scan(full, T0 + 2000, REF);
      const everything = JSON.stringify([store.dump(), full.dump(), admitted, refused, failed, logged]);
      assert.equal(admitted.kind, 'admitted');
      assert.equal(refused.kind, 'refused');
      assert.equal(failed.kind, 'storage-failed');
      assert.ok(!everything.includes(REF_TAIL) && !everything.toLowerCase().includes(REF_TAIL.toLowerCase()));
      assert.ok(!/@|\+27|name|phone|email/i.test(JSON.stringify([...store.queue.values()])));
    } finally {
      mock.restoreAll();
    }
  });

  it('queue rows carry exactly the interfaces.md fields', async () => {
    const store = await seeded([entry()]);
    await scan(store, T0);
    for (const row of store.queue.values()) assert.deepEqual(Object.keys(row).sort(), QUEUE_FIELDS);
    assert.equal(store.queue.size, 1);
  });

  it('manifest and batch requests never carry the reference; only the online check-in does', async () => {
    const timers = new FakeTimers();
    const store = await seeded([entry()]);
    await store.recordScan(queued(1), null);
    const handler = healthyServer(timers);
    const { fetchImpl, seen } = fakeFetch(handler);
    const controller = controllerFor(store, timers, fetchImpl);
    await controller.start();
    await controller.scan(REF);
    controller.stop();
    const sync = seen.filter((s) => s.url !== '/api/admin/checkin');
    assert.ok(sync.length >= 2);
    for (const s of sync) assert.ok(!(s.url + s.body).includes(REF_TAIL), `${s.url} leaked the reference`);
    const checkin = seen.filter((s) => s.url === '/api/admin/checkin');
    assert.equal(checkin.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(checkin[0].body) as object).sort(), ['bookingRef', 'deviceId', 'eventId']);
  });

  it('a storage error message names the failure kind only', () => {
    assert.ok(!new StoreError('quota', new Error(REF)).message.includes(REF_TAIL));
  });
});

// =====================================================================================
describe('decisions', () => {
  it('unknown key on a complete list refuses and is queued as audit', async () => {
    const store = await seeded([]);
    assert.deepEqual(await scan(store, T0), { kind: 'refused', code: 'not-on-device' });
    assert.equal(store.queue.size, 1);
  });

  it('unknown key on an incomplete list is cannot-decide and queues nothing', async () => {
    const store = await seeded([], T0, { complete: false });
    assert.deepEqual(await scan(store, T0), { kind: 'cannot-decide' });
    assert.equal(store.queue.size, 0);
  });

  it('an expired grant refuses even a valid ticket', async () => {
    const store = await seeded([entry()], T0, { grantExpiresAt: new Date(T0 - 1).toISOString() });
    assert.deepEqual(await scan(store, T0), { kind: 'refused', code: 'offline-expired' });
    assert.equal(store.entries.get(KEY)?.s, 'paid');
  });

  it('void, test-ticket and unpaid-style mismatches refuse and never mark the entry used', async () => {
    for (const [over, code] of [
      [{ s: 'void' as const }, 'void'],
      [{ x: true }, 'test_ticket'],
      [{ z: true as const }, 'test_ticket'],
    ] as const) {
      const store = await seeded([entry(over)]);
      assert.deepEqual(await scan(store, T0), { kind: 'refused', code });
      assert.equal(store.entries.get(KEY)?.c.length, 0);
    }
  });

  it('same-day second scan is refused; the next valid day admits again on a fresh list', async () => {
    const store = await seeded([entry()]);
    const first = await scan(store, T0);
    assert.equal(first.kind === 'admitted' && first.day, '2027-09-23');
    assert.deepEqual(await scan(store, T0 + 60_000), { kind: 'refused', code: 'already-checked-in' });
    const nextDay = Date.parse('2027-09-24T08:00:00.000Z');
    const stored = await store.readMeta();
    assert.ok(stored);
    await store.applyList(meta(nextDay, { listDay: '2027-09-24' }), [], false);
    const second = await scan(store, nextDay);
    assert.equal(second.kind === 'admitted' && second.day, '2027-09-24');
  });

  it('Africa/Johannesburg day edges: 23:59 is the 23rd, 00:01 on a fresh list is the 24th', async () => {
    const lateStore = await seeded([entry({ t: 'day-visitor', d: '2027-09-23' })], Date.parse('2027-09-23T21:00:00.000Z'));
    const late = await scan(lateStore, Date.parse('2027-09-23T21:59:00.000Z'));
    assert.equal(late.kind === 'admitted' && late.day, '2027-09-23');
    const freshSync = Date.parse('2027-09-23T22:00:30.000Z');
    const next = await seeded([entry({ t: 'day-visitor', d: '2027-09-24' }), entry({ k: 'e'.repeat(64), t: 'day-visitor', d: '2027-09-23' })], freshSync);
    const early = await scan(next, Date.parse('2027-09-23T22:01:00.000Z'));
    assert.equal(early.kind === 'admitted' && early.day, '2027-09-24');
  });

  it('after midnight on a list from the evening before the decision stays on the list day (ruling C2)', async () => {
    const store = await seeded([entry({ t: 'day-visitor', d: '2027-09-24' })], Date.parse('2027-09-23T21:00:00.000Z'));
    assert.deepEqual(await scan(store, Date.parse('2027-09-23T22:01:00.000Z')), { kind: 'refused', code: 'wrong_day' });
  });

  it('the stored clock offset is applied; a phone hours wrong decides the same day', async () => {
    const trueNow = Date.parse('2027-09-23T21:59:00.000Z');
    for (const skew of [-5 * HOUR, 3 * HOUR]) {
      const store = await seeded([entry({ t: 'day-visitor', d: '2027-09-23' })], Date.parse('2027-09-23T21:00:00.000Z'), { clockOffsetMs: -skew });
      const result = await scan(store, trueNow + skew);
      assert.equal(result.kind === 'admitted' && result.day, '2027-09-23', `skew ${skew}`);
    }
  });
});

// =====================================================================================
describe('durability', () => {
  it('admission is reported only after the queue write resolves', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    class Gated extends MemoryDoorStore {
      override async recordScan(s: QueuedScan, e: OfflineEntry | null) {
        await gate;
        return super.recordScan(s, e);
      }
    }
    const store = new Gated();
    await store.applyList(meta(T0), [entry()], true);
    let done = false;
    const pending = scan(store, T0).then((r) => ((done = true), r));
    await settle(30);
    assert.equal(done, false, 'reported before the write resolved');
    assert.equal(store.queue.size, 0);
    release();
    assert.equal((await pending).kind, 'admitted');
    assert.equal(store.queue.size, 1);
  });

  it('a rejected write is a visible failure: no admission, no row, entry untouched', async () => {
    const store = await seeded([entry()]);
    store.failWrites = 'quota';
    assert.deepEqual(await scan(store, T0), { kind: 'storage-failed', failure: 'quota' });
    assert.equal(store.queue.size, 0);
    assert.equal(store.entries.get(KEY)?.s, 'paid');
  });

  describe('rows leave the queue only for acknowledged event ids', () => {
    const cases: [string, (init: RequestInit) => Promise<Response> | Response, number][] = [
      ['500', () => new Response('boom', { status: 500 }), 3],
      ['partial result', (init) => json({ results: [{ eventId: (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events[0].eventId, recorded: true, conflict: null }] }), 2],
      ['429 with Retry-After', () => json({}, 429, { 'Retry-After': '90' }), 3],
      ['401', () => json({}, 401), 3],
      ['unknown ids acknowledged', () => json({ results: [{ eventId: 'not-mine' }] }), 3],
    ];
    for (const [name, answer, left] of cases) {
      it(name, async () => {
        const store = new MemoryDoorStore();
        for (let i = 1; i <= 3; i += 1) await store.recordScan(queued(i), null);
        const { fetchImpl } = fakeFetch((_u, init) => answer(init));
        const result = await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1');
        assert.equal(await store.queueSize(), left, JSON.stringify(result));
        if (name.startsWith('429')) assert.deepEqual(result, { kind: 'rate-limited', sent: 0, retryAfterMs: 90_000 });
        if (name === '401') assert.equal(result.kind, 'sign-in-needed');
      });
    }

    it('an unknown status word keeps the event', async () => {
      const store = new MemoryDoorStore();
      await store.recordScan(queued(1), null);
      const { fetchImpl } = fakeFetch(() => json({ results: [{ eventId: 'q-0001', recorded: true, conflict: null, status: 'maybe' }] }));
      await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1');
      assert.equal(await store.queueSize(), 1);
    });

    // interfaces.md:311 gives each result { eventId, recorded: boolean, conflict }. A bare id has no decision.
    it('D8: a bare { eventId } with no recorded flag is not a decision and keeps the event', async () => {
      const store = new MemoryDoorStore();
      await store.recordScan(queued(1), null);
      const { fetchImpl } = fakeFetch(() => json({ results: [{ eventId: 'q-0001' }] }));
      await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1');
      assert.equal(await store.queueSize(), 1);
    });

    it('an id the server names that was not in this batch removes nothing', async () => {
      const store = new MemoryDoorStore();
      for (let i = 1; i <= 250; i += 1) await store.recordScan(queued(i), null);
      const { fetchImpl } = fakeFetch(() => json({ results: [{ eventId: 'q-0250', recorded: true, conflict: null }] }));
      await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1');
      assert.equal(await store.queueSize(), 250);
      assert.ok(store.queue.has('q-0250'));
    });

    it('timeout', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const store = new MemoryDoorStore();
        await store.recordScan(queued(1), null);
        const { fetchImpl } = fakeFetch((_u, init) => abortable(init));
        const pending = uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1');
        await settle();
        mock.timers.tick(30_000);
        assert.equal((await pending).kind, 'offline');
        assert.equal(await store.queueSize(), 1);
      } finally {
        mock.timers.reset();
      }
    });
  });

  it('the queue survives wipes, a full replacement and a salt change', async () => {
    const store = await seeded([entry()]);
    await scan(store, T0);
    await store.wipeList();
    assert.equal(store.queue.size, 1);
    await store.applyList(meta(T0, { salt: 'aabbccdd' }), [entry({ k: 'c'.repeat(64) })], true);
    assert.equal(store.queue.size, 1);
    const { fetchImpl } = fakeFetch(() => json(manifest(T0, { salt: '99887766', iterations: 2 })));
    const pulled = await pullList({ store, fetchImpl, now: () => T0 }, UID);
    assert.equal(pulled.kind, 'ok');
    assert.equal(store.queue.size, 1);
  });

  it('a 401 on the list route wipes the list but never the queue', async () => {
    for (const status of [401, 403]) {
      const store = await seeded([entry()]);
      await scan(store, T0);
      const { fetchImpl } = fakeFetch(() => json({}, status));
      const pulled = await pullList({ store, fetchImpl, now: () => T0 }, UID);
      assert.equal(pulled.kind, 'unauthorized');
      assert.equal(store.meta, null);
      assert.equal(store.entries.size, 0);
      assert.equal(store.queue.size, 1);
    }
  });

  it('uploads in batches of at most 200, oldest first, per-ticket order kept', async () => {
    const store = new MemoryDoorStore();
    for (let i = 1; i <= 450; i += 1) await store.recordScan(queued(i, { k: i % 2 === 0 ? KEY : 'd'.repeat(64) }), null);
    const { fetchImpl, seen } = fakeFetch((_u, init) => {
      const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events;
      return json({ results: events.map((e) => ({ eventId: e.eventId, recorded: true, conflict: null })) });
    });
    const result = await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1');
    assert.deepEqual(result, { kind: 'done', sent: 450 });
    const batches = seen.map((s) => (JSON.parse(s.body) as { events: { eventId: string; k: string }[] }).events);
    assert.deepEqual(batches.map((b) => b.length), [200, 200, 50]);
    const order = batches.flat().map((e) => e.eventId);
    assert.deepEqual(order, [...order].sort());
    assert.equal(await store.queueSize(), 0);
  });

  it('D6: one permanently rejected event must not block every later one', async () => {
    const store = new MemoryDoorStore();
    for (let i = 1; i <= 250; i += 1) await store.recordScan(queued(i), null);
    const { fetchImpl } = fakeFetch((_u, init) => {
      const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events;
      return events.some((e) => e.eventId === 'q-0001') ? json({ error: 'invalid' }, 400) : json({ results: events.map((e) => ({ eventId: e.eventId, recorded: true, conflict: null })) });
    });
    for (let round = 0; round < 3; round += 1) await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1');
    assert.ok((await store.queueSize()) < 250, 'the queue never drains past the first rejected batch');
  });

  it('D7 (expected red): scans of one ticket in the same millisecond upload in scan order', { todo: 'ordering tie-break is a random event id' }, async () => {
    const store = await seeded([entry()]);
    await scan(store, T0, REF, 'zzzz-first');
    await scan(store, T0, REF, 'aaaa-second');
    const order = (await store.queuedScans(10)).map((s) => s.eventId);
    assert.deepEqual(order, ['zzzz-first', 'aaaa-second']);
  });

  it('D5: a list change between the read and the write is not overwritten by a stale entry', async () => {
    let reached: () => void = () => undefined;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    class Gated extends MemoryDoorStore {
      override async recordScan(s: QueuedScan, e: OfflineEntry | null) {
        reached();
        await gate;
        return super.recordScan(s, e);
      }
    }
    const store = new Gated();
    await store.applyList(meta(T0), [entry()], true);
    const pending = scan(store, T0);
    await atWrite;
    await store.applyList(meta(T0, { cursor: 'c3' }), [entry({ s: 'void' })], false);
    release();
    await pending;
    assert.equal(store.entries.get(KEY)?.s, 'void', 'a voided ticket was resurrected as checked-in');
  });
});

// =====================================================================================
describe('sync', () => {
  const deps = (store: MemoryDoorStore, fetchImpl: typeof fetch) => ({ store, fetchImpl, now: () => T0 });

  it('a captive portal (200 HTML) counts as offline and changes nothing', async () => {
    const store = await seeded([entry()]);
    const before = store.dump();
    const { fetchImpl } = fakeFetch(() => new Response('<html>log in to wifi</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    assert.deepEqual(await pullList(deps(store, fetchImpl), UID), { kind: 'offline' });
    assert.equal(store.dump(), before);
  });

  it('a hung request counts as offline after the timeout (delta 5 s, full 30 s)', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      for (const [seededList, ms] of [[true, 5_000], [false, 30_000]] as const) {
        const store = seededList ? await seeded([entry()]) : new MemoryDoorStore();
        const { fetchImpl } = fakeFetch((_u, init) => abortable(init));
        const pending = pullList(deps(store, fetchImpl), UID);
        await settle();
        mock.timers.tick(ms);
        assert.deepEqual(await pending, { kind: 'offline' });
      }
    } finally {
      mock.timers.reset();
    }
  });

  it('D1: headers arrive, the body stalls (half-open): the pull still gives up', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const stalled = { status: 200, headers: new Headers(), json: () => new Promise(() => undefined) } as unknown as Response; // minimal stand-in for a stalled body
      const { fetchImpl } = fakeFetch(() => stalled);
      const pending = pullList(deps(await seeded([entry()]), fetchImpl), UID);
      await settle();
      mock.timers.tick(120_000);
      const verdict = await Promise.race([pending.then(() => 'settled'), settle(40).then(() => 'hung')]);
      assert.equal(verdict, 'settled', 'pullList never returns, so the sync loop dies with busy=true');
    } finally {
      mock.timers.reset();
    }
  });

  it('Retry-After is honoured on the list route', async () => {
    const { fetchImpl } = fakeFetch(() => json({}, 429, { 'Retry-After': '45' }));
    assert.deepEqual(await pullList(deps(await seeded([entry()]), fetchImpl), UID), { kind: 'rate-limited', retryAfterMs: 45_000 });
  });

  it('full:true replaces list, salt and iterations; a delta merges', async () => {
    const store = await seeded([entry({ k: '1'.repeat(64) })]);
    const second = entry({ k: '2'.repeat(64) });
    let answer = manifest(T0, { full: false, entries: [second] });
    const { fetchImpl, seen } = fakeFetch(() => json(answer));
    assert.equal((await pullList(deps(store, fetchImpl), UID)).kind, 'ok');
    assert.ok(seen[0].url.includes('since='));
    assert.deepEqual([...store.entries.keys()].sort(), ['1'.repeat(64), '2'.repeat(64)]);
    answer = manifest(T0, { full: true, salt: 'abcdef01', iterations: 7, entries: [entry({ k: '3'.repeat(64) })] });
    assert.equal((await pullList(deps(store, fetchImpl), UID)).kind, 'ok');
    assert.deepEqual([...store.entries.keys()], ['3'.repeat(64)]);
    assert.equal(store.meta?.salt, 'abcdef01');
    assert.equal(store.meta?.iterations, 7);
  });

  it('a manifest without listStamp or complete is rejected and leaves the list alone', async () => {
    for (const drop of ['listStamp', 'complete']) {
      const store = await seeded([entry()]);
      const before = store.dump();
      const body = manifest(T0);
      delete body[drop];
      const { fetchImpl } = fakeFetch(() => json(body));
      assert.deepEqual(await pullList(deps(store, fetchImpl), UID), { kind: 'offline' }, drop);
      assert.equal(store.dump(), before);
    }
  });

  it('a delta for another show wipes the list; a full list for another show replaces it', async () => {
    const store = await seeded([entry()]);
    const { fetchImpl } = fakeFetch(() => json(manifest(T0, { full: false, showId: 'show-2' })));
    assert.deepEqual(await pullList(deps(store, fetchImpl), UID), { kind: 'offline' });
    assert.equal(store.meta, null);
    const { fetchImpl: full } = fakeFetch(() => json(manifest(T0, { showId: 'show-2' })));
    assert.equal((await pullList(deps(store, full), UID)).kind, 'ok');
    assert.equal((await store.readMeta())?.showId, 'show-2'); // re-read: the earlier null assertion narrowed the field
  });

  it('another account cannot read the previous list; its queue goes up under the new session with the old uid kept', async () => {
    const store = await seeded([entry()]);
    await scan(store, T0);
    const timers = new FakeTimers();
    const server = healthyServer(timers);
    const { fetchImpl, seen } = fakeFetch((url, init, all) => {
      if (url === '/api/admin/checkin') throw new TypeError('network down');
      return server(url, init, all);
    });
    const controller = controllerFor(store, timers, fetchImpl, 'uid-b');
    assert.deepEqual(await controller.scan(REF).then((o) => (o.via === 'offline' ? o.result : o)), { kind: 'cannot-decide' });
    await controller.start();
    controller.stop();
    const manifestCall = seen.find((s) => s.url.startsWith(MANIFEST_PATH));
    assert.ok(manifestCall && !manifestCall.url.includes('since='), 'a different account must ask for a full list');
    const batch = seen.find((s) => s.url === BATCH_PATH);
    assert.ok(batch);
    const sent = (JSON.parse(batch.body) as { events: { scannedByUid: string }[] }).events;
    assert.deepEqual(sent.map((e) => e.scannedByUid), [UID]);
    assert.equal(store.queue.size, 0);
  });
});

// =====================================================================================
describe('one event id per scan', () => {
  it('the id in the online request is the id of the queued offline event', async () => {
    const timers = new FakeTimers();
    const store = await seeded([entry()]);
    const { fetchImpl, seen } = fakeFetch((url) => {
      if (url === '/api/admin/checkin') throw new TypeError('network down');
      return json({});
    });
    const controller = controllerFor(store, timers, fetchImpl);
    const outcome = await controller.scan(REF);
    assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
    const sentId = (JSON.parse(seen[0].body) as { eventId: string }).eventId;
    assert.deepEqual([...store.queue.keys()], [sentId]);
  });

  it('an unanswered online request (5 s) falls back with the same id', async () => {
    const timers = new FakeTimers();
    const store = await seeded([entry()]);
    const { fetchImpl, seen } = fakeFetch((_u, init) => abortable(init));
    const controller = controllerFor(store, timers, fetchImpl);
    const pending = controller.scan(REF);
    await settle();
    await timers.advance(5_000);
    const outcome = await pending;
    assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
    assert.deepEqual([...store.queue.keys()], [(JSON.parse(seen[0].body) as { eventId: string }).eventId]);
  });
});

// =====================================================================================
describe('scanProof', () => {
  it('matches an independent PBKDF2(64) + HMAC-SHA256 computation, and k is bytes 0-31', async () => {
    assert.equal(normalizeManualBookingRef(REF), REF);
    const store = await seeded([entry()]);
    await scan(store, T0, REF, 'proof-event-1');
    const row = store.queue.get('proof-event-1');
    const expected = independent(REF, 'proof-event-1');
    assert.equal(row?.k, expected.k);
    assert.equal(row?.scanProof, expected.proof);
    assert.notEqual(independent(REF, 'proof-event-2').proof, expected.proof);
  });
});

// =====================================================================================
describe('request budget over a simulated hour', () => {
  async function simulate(handler: (timers: FakeTimers) => Handler, store: MemoryDoorStore) {
    const timers = new FakeTimers();
    const { fetchImpl, seen } = fakeFetch(handler(timers));
    const controller = controllerFor(store, timers, fetchImpl);
    await controller.start();
    await timers.advance(HOUR);
    controller.stop();
    const manifests = seen.filter((s) => s.url.startsWith(MANIFEST_PATH));
    return { deltas: manifests.filter((s) => s.url.includes('since=')).length, fulls: manifests.filter((s) => !s.url.includes('since=')).length, timers };
  }

  it('healthy and online: at most 60 deltas and 6 full lists', async () => {
    const { deltas, fulls } = await simulate(healthyServer, new MemoryDoorStore());
    assert.ok(deltas <= 60 && fulls <= 6, `${deltas} deltas, ${fulls} fulls`);
    assert.ok(deltas > 0);
  });

  it('D3: a persistently failing server, no list yet: at most 6 full lists an hour', async () => {
    const { fulls } = await simulate(() => () => new Response('down', { status: 503 }), new MemoryDoorStore());
    assert.ok(fulls <= 6, `${fulls} full-list requests in one hour`);
  });

  it('D3b: a persistently failing server with a list: at most 60 deltas an hour', async () => {
    const { deltas } = await simulate(() => () => new Response('down', { status: 503 }), await seeded([entry()]));
    assert.ok(deltas <= 60, `${deltas} deltas in one hour`);
  });

  it('D2: a 429 on the batch upload delays the next round by its Retry-After', async () => {
    const timers = new FakeTimers();
    const store = await seeded([entry()]);
    await store.recordScan(queued(1), null);
    const base = healthyServer(timers);
    const { fetchImpl } = fakeFetch((url, init, seen) => (url === BATCH_PATH ? json({}, 429, { 'Retry-After': '900' }) : base(url, init, seen)));
    const controller = controllerFor(store, timers, fetchImpl);
    await controller.start();
    const next = [...timers.live.values()].map((t) => t.ms);
    controller.stop();
    assert.ok(next.every((ms) => ms >= 900_000) || next.length === 0, `next round in ${next.join(',')} ms`);
  });

  it('D4: a scan during a running sync round leaves exactly one timer chain', async () => {
    const timers = new FakeTimers();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const base = healthyServer(timers);
    const { fetchImpl } = fakeFetch(async (url, init, seen) => {
      if (url === '/api/admin/checkin') throw new TypeError('down');
      if (url.startsWith(MANIFEST_PATH)) await gate;
      return base(url, init, seen);
    });
    const controller = controllerFor(new MemoryDoorStore(), timers, fetchImpl);
    const started = controller.start();
    await settle();
    await controller.scan(REF);
    release();
    await started;
    assert.equal(timers.live.size, 1, `${timers.live.size} live timers: a second chain was leaked`);
    controller.stop();
  });
});

// =====================================================================================
// Scanner controller rules (interfaces.md, 5 Dec rulings b, c, d).
const html = (status: number): Response => new Response('<html><body>gateway</body></html>', { status, headers: { 'content-type': 'text/html' } });

describe('controller rule (b): what each online answer does', () => {
  async function scanWith(answer: (init: RequestInit) => Promise<Response> | Response, advanceMs = 0) {
    const timers = new FakeTimers();
    const store = await seeded([entry()]);
    await store.recordScan(queued(1, { k: 'e'.repeat(64) }), null); // a queued scan that must survive
    const { fetchImpl, seen } = fakeFetch((url, init) => (url === '/api/admin/checkin' ? answer(init) : json({})));
    const controller = controllerFor(store, timers, fetchImpl);
    const pending = controller.scan(REF);
    await settle();
    if (advanceMs > 0) await timers.advance(advanceMs);
    const outcome = await pending;
    const sentId = (JSON.parse(seen[0].body) as { eventId: string }).eventId;
    return { outcome, store, controller, sentId };
  }

  const fallbacks: [string, () => Promise<Response> | Response, number][] = [
    ['a 5 s timeout', () => new Promise<Response>(() => undefined), 5_000],
    ['a 503 with an HTML body', () => html(503), 0],
    ['a 500 with a JSON body', () => json({ error: 'x' }, 500), 0],
    ['a 200 with an HTML body', () => html(200), 0],
    ['a JSON infra-error', () => json({ code: 'infra-error' }, 200), 0],
  ];
  for (const [name, answer, advanceMs] of fallbacks) {
    it(`${name} decides offline with the same eventId`, async () => {
      const { outcome, store, sentId } = await scanWith(async (init) => (advanceMs > 0 ? abortable(init) : answer()), advanceMs);
      assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
      assert.ok(store.queue.has(sentId), 'the offline event carries the id the online request sent');
    });
  }

  for (const [name, response] of [
    ['401 JSON', () => json({ error: 'no' }, 401)],
    ['403 HTML', () => html(403)],
  ] as const) {
    it(`${name}: no offline admission, list wiped, queue kept, sign-in asked`, async () => {
      const { outcome, store, controller, sentId } = await scanWith(() => response());
      assert.deepEqual(outcome, { via: 'none', reason: 'sign-in' });
      assert.equal(store.queue.has(sentId), false);
      assert.equal(store.entries.size, 0, 'the list is wiped');
      assert.ok(store.queue.has('q-0001'), 'the earlier queued scan stays');
      assert.equal(controller.getState().signInNeeded, true);
    });
  }

  it('429: no offline decision, nothing queued, stays online', async () => {
    const { outcome, store, controller, sentId } = await scanWith(() => json({ error: 'slow' }, 429, { 'Retry-After': '30' }));
    assert.deepEqual(outcome, { via: 'none', reason: 'busy' });
    assert.equal(store.queue.has(sentId), false);
    assert.equal(controller.getState().mode, 'online');
  });

  it('a 409 JSON refusal is the decision, shown as is', async () => {
    const { outcome, store, sentId } = await scanWith(() => json({ success: false, code: 'already-checked-in' }, 409));
    assert.ok(outcome.via === 'online' && outcome.status === 409);
    assert.equal(store.queue.has(sentId), false);
  });
});

describe('controller rule (c): an online admission is remembered for the offline path', () => {
  function adminThenDown() {
    let down = false;
    const { fetchImpl } = fakeFetch((url) => {
      if (url !== '/api/admin/checkin') return json({});
      if (down) throw new TypeError('network down');
      return json({ success: true, firstAdmission: true, serverNow: new Date(T0).toISOString(), ticket: { day: '2027-09-23' } });
    });
    return { fetchImpl, goDown: () => (down = true) };
  }

  it('online admit, then offline rescan before any delta, is already-checked-in', async () => {
    const store = await seeded([entry()]);
    const { fetchImpl, goDown } = adminThenDown();
    const controller = controllerFor(store, new FakeTimers(), fetchImpl);
    const first = await controller.scan(REF);
    assert.equal(first.via, 'online');
    goDown();
    const second = await controller.scan(REF);
    assert.deepEqual(second.via === 'offline' && second.result, { kind: 'refused', code: 'already-checked-in' });
  });

  it('the mark survives a reload (a new controller on the same store)', async () => {
    const store = await seeded([entry()]);
    const { fetchImpl, goDown } = adminThenDown();
    await controllerFor(store, new FakeTimers(), fetchImpl).scan(REF);
    goDown();
    const reloaded = controllerFor(store, new FakeTimers(), fetchImpl);
    const again = await reloaded.scan(REF);
    assert.deepEqual(again.via === 'offline' && again.result, { kind: 'refused', code: 'already-checked-in' });
  });

  it('a delta whose entry already carries the day drops the mark, the list then decides alone', async () => {
    const store = await seeded([entry()]);
    const { fetchImpl, goDown } = adminThenDown();
    await controllerFor(store, new FakeTimers(), fetchImpl).scan(REF);
    goDown();
    // The server's delta names the day: the list is the truth, the mark is redundant. Scanning
    // still refuses (the list says used), and nothing keeps a separate record that outlives it.
    await store.applyList(meta(T0, { cursor: 'c3' }), [entry({ s: 'checked-in', c: ['2027-09-23'] })], false);
    const again = await controllerFor(store, new FakeTimers(), fetchImpl).scan(REF);
    assert.deepEqual(again.via === 'offline' && again.result, { kind: 'refused', code: 'already-checked-in' });
    const dump = JSON.stringify([...store.entries.values()]);
    assert.ok(!dump.includes('"marks"'), 'no leftover mark record in the entries');
  });
});

describe('controller rule (d): the clock never goes backwards', () => {
  const GRANT_MS = 6 * HOUR;
  async function offlineAfterGrantEnd() {
    const timers = new FakeTimers();
    const store = new MemoryDoorStore();
    let serverUp = true;
    const base = healthyServer(timers);
    const { fetchImpl } = fakeFetch((url, init, seen) => {
      if (!serverUp) throw new TypeError('network down');
      return base(url, init, seen);
    });
    const first = controllerFor(store, timers, fetchImpl);
    await first.start();
    serverUp = false;
    await timers.advance(GRANT_MS + HOUR); // the grant ended an hour ago
    first.stop();
    const reloaded = controllerFor(store, timers, fetchImpl);
    await reloaded.start();
    return { timers, store, reloaded, fetchImpl, setServer: (up: boolean) => (serverUp = up) };
  }

  it('wall clock set back 3 h after a reload: the grant still counts as expired', async () => {
    const { timers, reloaded } = await offlineAfterGrantEnd();
    timers.now -= 3 * HOUR; // back inside the grant by the wall clock alone
    const outcome = await reloaded.scan(REF);
    reloaded.stop();
    assert.notEqual(outcome.via === 'offline' && outcome.result.kind, 'admitted');
    assert.equal(outcome.via === 'offline' && outcome.result.kind === 'refused' && outcome.result.code, 'offline-expired');
  });

  it('the clock warning shows when a scan sees the clock behind the high-water time', async () => {
    const { timers, reloaded } = await offlineAfterGrantEnd();
    timers.now -= 3 * HOUR;
    await reloaded.scan(REF);
    assert.equal(reloaded.getState().clockWarning, true);
    reloaded.stop();
  });

  it('a successful sync resets the high-water time: scanning is allowed again, no warning', async () => {
    const { timers, reloaded, setServer } = await offlineAfterGrantEnd();
    timers.now -= 3 * HOUR;
    setServer(true);
    await reloaded.tick(); // a probe that syncs: the server clock is the new truth
    assert.equal(reloaded.getState().mode, 'online');
    setServer(false);
    const outcome = await reloaded.scan(REF);
    reloaded.stop();
    assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
    assert.equal(reloaded.getState().clockWarning, false);
  });
});

// =====================================================================================
describe('review rows R1 to R3: races, stale writes, a bad clock reading', () => {
  it('R1: two concurrent offline scans of one ticket admit once, refuse once, queue one admission', async () => {
    const store = await seeded([entry()]);
    const [a, b] = await Promise.all([scan(store, T0, REF, 'r1-a'), scan(store, T0, REF, 'r1-b')]);
    assert.deepEqual([a.kind, b.kind].sort(), ['admitted', 'refused']);
    const refused = a.kind === 'refused' ? a : b;
    assert.deepEqual(refused, { kind: 'refused', code: 'already-checked-in' });
    assert.equal([...store.queue.values()].filter((row) => row.outcome === 'admit').length, 1);
    assert.deepEqual(store.entries.get(KEY)?.c, ['2027-09-23']);
  });

  it('R2: a write decided on a stale entry after a void arrived is refused as stale and leaves nothing', async () => {
    const store = await seeded([entry()]);
    const stale = entry();
    const stored = await store.readMeta();
    assert.ok(stored);
    store.entries.set(KEY, entry({ s: 'void' })); // the void arrived between the read and the write
    const outcome = await store.recordScan(queued(1), stale, { version: listVersion(stored), effectiveMs: T0 });
    assert.equal(outcome, 'stale');
    assert.equal(store.entries.get(KEY)?.s, 'void');
    assert.equal(store.queue.size, 0);
  });

  it('R2b: a write decided on a list that was replaced meanwhile is stale', async () => {
    const store = await seeded([entry()]);
    const stored = await store.readMeta();
    assert.ok(stored);
    await store.applyList(meta(T0 + 1000, { cursor: 'c9', lastSyncServerAt: new Date(T0 + 1000).toISOString() }), [entry()], false);
    assert.equal(await store.recordScan(queued(1), entry(), { version: listVersion(stored), effectiveMs: T0 }), 'stale');
    assert.equal(store.queue.size, 0);
  });

  it('R3: an unusable clock reading warns but the phone stays online and scans still ask the server first', async () => {
    const timers = new FakeTimers();
    const store = new MemoryDoorStore();
    const { fetchImpl, seen } = fakeFetch((url) => {
      if (url.startsWith(MANIFEST_PATH)) return json(manifest(timers.now + 2 * 24 * HOUR));
      return json({ success: true });
    });
    const controller = controllerFor(store, timers, fetchImpl);
    await controller.start();
    assert.equal(controller.getState().clockWarning, true);
    assert.equal(controller.getState().mode, 'online');
    const outcome = await controller.scan(REF);
    controller.stop();
    assert.equal(outcome.via, 'online');
    assert.ok(seen.some((request) => request.url === '/api/admin/checkin'));
  });
});

describe('review row R5: the page keeps a digest, never the reference', () => {
  it('equal normalised references give one digest; it is 64 hex and holds no reference', async () => {
    const one = await scanDigest(REF);
    assert.equal(one, await scanDigest(REF.toLowerCase()));
    assert.equal(one, await scanDigest(`  ${REF}  `));
    assert.notEqual(one, await scanDigest('SAOC-2027-ZZZZZZZZZZZZ'));
    assert.match(one, /^[0-9a-f]{64}$/);
    assert.ok(!one.toUpperCase().includes(REF_TAIL));
  });
});

describe('review row R6: sign-out leaves the queue and removes the list', () => {
  class SpyStore extends MemoryDoorStore {
    calls: string[] = [];
    wipeFailures = 0;
    override async setSignedOut(value: boolean): Promise<void> {
      this.calls.push(`signedOut:${value}`);
      await super.setSignedOut(value);
    }
    override async wipeList(): Promise<void> {
      this.calls.push('wipe');
      if (this.wipeFailures > 0) {
        this.wipeFailures -= 1;
        throw new StoreError('failed');
      }
      await super.wipeList();
    }
  }
  async function spy(withQueue: boolean) {
    const store = new SpyStore();
    await store.applyList(meta(T0), [entry()], true);
    if (withQueue) await store.recordScan(queued(1), null);
    return store;
  }
  const quiet = () => mock.method(console, 'error', () => undefined);

  it('signed-out marker: the list reads as absent, a late pull writes nothing, the queue is untouched', async () => {
    const store = await spy(true);
    await store.setSignedOut(true);
    assert.equal(await store.readMeta(), null);
    await store.applyList(meta(T0 + 5000, { cursor: 'late' }), [entry({ k: 'd'.repeat(64) })], true);
    assert.equal(store.entries.has('d'.repeat(64)), false, 'the late list was not written');
    assert.equal(store.queue.size, 1);
  });

  it('marks first, then wipes; the list goes, the queue stays, the database is not deleted', async () => {
    const store = await spy(true);
    let deleted = 0;
    const result = await wipeDoorPhoneOnSignOut({ store, deleteDatabase: async () => void (deleted += 1) });
    assert.equal(result, 'wiped');
    assert.deepEqual(store.calls, ['signedOut:true', 'wipe']);
    assert.equal(store.entries.size, 0);
    assert.equal(store.queue.size, 1);
    assert.equal(deleted, 0);
  });

  it('a wipe that fails once is retried', async () => {
    const store = await spy(true);
    store.wipeFailures = 1;
    assert.equal(await wipeDoorPhoneOnSignOut({ store, deleteDatabase: async () => undefined }), 'wiped');
    assert.equal(store.calls.filter((call) => call === 'wipe').length, 2);
  });

  it('wipes that keep failing with a queued scan: failed, nothing deleted, queue kept', async () => {
    const log = quiet();
    try {
      const store = await spy(true);
      store.wipeFailures = 5;
      let deleted = 0;
      assert.equal(await wipeDoorPhoneOnSignOut({ store, deleteDatabase: async () => void (deleted += 1) }), 'failed');
      assert.equal(deleted, 0);
      assert.equal(store.queue.size, 1);
    } finally {
      log.mock.restore();
    }
  });

  it('wipes that keep failing with an empty queue: the database is deleted', async () => {
    const store = await spy(false);
    store.wipeFailures = 5;
    let deleted = 0;
    assert.equal(await wipeDoorPhoneOnSignOut({ store, deleteDatabase: async () => void (deleted += 1) }), 'database-deleted');
    assert.equal(deleted, 1);
  });
});

describe('review row R7 and the rulings on marks and clock floors', () => {
  it('a void wins over a local admitted mark', async () => {
    const store = await seeded([entry({ s: 'void' })]);
    await store.markAdmitted(KEY, '2027-09-23');
    assert.equal(store.entries.get(KEY)?.s, 'void');
    assert.deepEqual(store.entries.get(KEY)?.c, []);
  });

  it('a mark for a key the list does not hold creates nothing', async () => {
    const store = await seeded([]);
    await store.markAdmitted(KEY, '2027-09-23');
    assert.equal(store.entries.size, 0);
  });

  it('highWaterMs floor: a phone clock set back still decides with the floor (grant already over)', async () => {
    const store = await seeded([entry()], T0, { highWaterMs: T0 + 7 * HOUR });
    assert.deepEqual(await scan(store, T0 + 4 * HOUR), { kind: 'refused', code: 'offline-expired' });
  });

  it('without a floor the same set-back clock would admit (the floor is what refuses above)', async () => {
    const store = await seeded([entry()]);
    assert.equal((await scan(store, T0 + 4 * HOUR)).kind, 'admitted');
  });

  it('a delta with another salt or iterations: the list goes, the queue stays, one full list is fetched', async () => {
    const store = await seeded([entry()]);
    await store.recordScan(queued(1), null);
    const { fetchImpl, seen } = fakeFetch((url) =>
      url.includes('since=')
        ? json(manifest(T0, { full: false, entries: [], salt: 'aa11aa11', iterations: 2 }))
        : json(manifest(T0, { salt: 'aa11aa11', iterations: 2, entries: [entry({ k: 'c'.repeat(64) })] }))
    );
    const result = await pullList({ store, fetchImpl, now: () => T0 }, UID);
    assert.equal(result.kind, 'ok');
    assert.equal(result.kind === 'ok' && result.full, true);
    assert.equal(seen.length, 2);
    assert.ok(seen[0].url.includes('since=') && !seen[1].url.includes('since='));
    assert.equal(store.queue.size, 1);
    assert.equal(store.meta?.salt, 'aa11aa11');
    assert.deepEqual([...store.entries.keys()], ['c'.repeat(64)]);
  });
});

// =====================================================================================
// Round 3 rulings (lead brief 5 Dec), written from the rulings and not from the dev's code.
function keyFor(ref: string, salt: string): string {
  return pbkdf2Sync(normalizeManualBookingRef(ref), Buffer.from(salt, 'hex'), ITER, 64, 'sha256').subarray(0, 32).toString('hex');
}

const SALT2 = 'aa11bb22cc33dd44';
const SALT3 = '1122334455667788';
const iso = (ms: number) => new Date(ms).toISOString();

describe('round 3 ruling 1: a replaced list keeps the old parameters and their marks to the end of that day', () => {
  async function replaced(salt: string, atMs: number, store: MemoryDoorStore, over: Partial<StoredListMeta> = {}) {
    await store.applyList(
      meta(atMs, { salt, cursor: `n-${salt}`, listStamp: `v1.1.${salt.padEnd(64, 'c')}`, ...over }),
      [entry({ k: keyFor(REF, salt) })],
      true
    );
  }

  it('admitted under the old salt, scanned under the new one: already checked in; and again after a second replacement', async () => {
    const store = await seeded([entry()]);
    assert.equal((await scan(store, T0, REF, 'o1')).kind, 'admitted');
    await replaced(SALT2, T0 + HOUR, store);
    assert.deepEqual(await scan(store, T0 + HOUR + 1000, REF, 'o2'), { kind: 'refused', code: 'already-checked-in' });
    await replaced(SALT3, T0 + 2 * HOUR, store);
    assert.deepEqual(await scan(store, T0 + 2 * HOUR + 1000, REF, 'o3'), { kind: 'refused', code: 'already-checked-in' });
  });

  it('a different ticket is not refused by the old marks', async () => {
    const store = await seeded([entry()]);
    assert.equal((await scan(store, T0, REF, 'p1')).kind, 'admitted');
    const other = 'SAOC-2027-ABCDEFGHJKMP';
    await store.applyList(
      meta(T0 + HOUR, { salt: SALT2, cursor: 'n-other' }),
      [entry({ k: keyFor(REF, SALT2) }), entry({ k: keyFor(other, SALT2) })],
      true
    );
    assert.equal((await scan(store, T0 + HOUR + 1000, other, 'p2')).kind, 'admitted');
  });

  it('marks are dropped only by day rollover: a list of the next day admits again and forgets the old parameters', async () => {
    const store = await seeded([entry()]);
    assert.equal((await scan(store, T0, REF, 'q1')).kind, 'admitted');
    await replaced(SALT2, T0 + HOUR, store);
    assert.ok((await store.retiredParams()).length > 0, 'the old parameters are kept within their day');
    const nextDay = T0 + 24 * HOUR;
    await replaced(SALT2, nextDay, store, { listDay: '2027-09-24', cursor: 'n-day2' });
    assert.deepEqual(await store.retiredParams(), []);
    const again = await scan(store, nextDay + 1000, REF, 'q2');
    assert.equal(again.kind, 'admitted');
    assert.equal(again.kind === 'admitted' && again.day, '2027-09-24');
  });
});

describe('round 3 ruling 2: effective time keeps advancing by monotonic time when the wall clock is set back', () => {
  async function phone(wallMonoRun: (set: { wall: (ms: number) => void; mono: (ms: number) => void }) => void) {
    const timers = new FakeTimers();
    let wall = T0;
    let mono = 0;
    let up = true;
    const base = healthyServer(timers);
    const { fetchImpl } = fakeFetch((url, init, seen) => {
      if (!up) throw new TypeError('network down');
      return base(url, init, seen);
    });
    const store = new MemoryDoorStore();
    const controller = new DoorController({
      store,
      fetchImpl,
      now: () => wall,
      sessionUid: UID,
      newId: () => `m-${(mono += 0)}-${Math.random()}`,
      monotonic: () => mono,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      requestPersistence: async () => true,
    });
    await controller.start(); // a good pull at wall T0, grant ends at T0 + 6 h
    up = false;
    wallMonoRun({ wall: (ms) => (wall = ms), mono: (ms) => (mono = ms) });
    const outcome = await controller.scan(REF);
    controller.stop();
    return outcome;
  }

  it('7 h of real time pass, the wall clock is set back 4 h on the way: the grant still counts as over', async () => {
    const outcome = await phone(({ wall, mono }) => {
      mono(5 * HOUR);
      wall(T0 + 5 * HOUR);
      wall(T0 + HOUR); // someone sets the phone back 4 h
      mono(7 * HOUR);
      wall(T0 + 3 * HOUR); // by the wall clock alone the grant (6 h) is still open
    });
    assert.equal(outcome.via === 'offline' && outcome.result.kind === 'refused' && outcome.result.code, 'offline-expired');
  });

  it('control: 3 h of real time with a set-back wall clock inside the grant is still admitted', async () => {
    const outcome = await phone(({ wall, mono }) => {
      mono(3 * HOUR);
      wall(T0 + HOUR); // set back by 2 h, real time 3 h, grant open
    });
    assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
  });
});

describe('round 3 ruling 3: an online admission whose local mark cannot be written', () => {
  function checkinServer(timers: FakeTimers) {
    const base = healthyServer(timers);
    let calls = 0;
    const { fetchImpl } = fakeFetch((url, init, seen) => {
      if (url !== '/api/admin/checkin') return base(url, init, seen);
      calls += 1;
      return json({ success: true, firstAdmission: true, serverNow: iso(timers.now), ticket: { day: '2027-09-23' } });
    });
    return { fetchImpl, calls: () => calls };
  }

  it('the admit is shown, the mark is held, a second scan this session is refused locally, and the write is retried', async () => {
    const timers = new FakeTimers();
    const store = await seeded([entry()]);
    const { fetchImpl, calls } = checkinServer(timers);
    const controller = controllerFor(store, timers, fetchImpl);
    await controller.start();
    store.failWrites = 'quota';
    const first = await controller.scan(REF);
    assert.ok(first.via === 'online' && first.status === 200, 'the server admitted and that is shown');
    assert.equal(controller.getState().storageFailure, 'quota', 'the failure is counted in the state');
    const second = await controller.scan(REF);
    assert.deepEqual(second.via === 'offline' && second.result, { kind: 'refused', code: 'already-checked-in' });
    assert.equal(calls(), 1, 'the second scan never reached the server');
    store.failWrites = null;
    await controller.tick();
    assert.deepEqual(await store.markedDays(KEY), ['2027-09-23'], 'the held mark is written once storage works');
    assert.equal(controller.getState().storageFailure, null);
    controller.stop();
  });
});

describe('round 3 ruling 4: a batch answered 400 at every level', () => {
  async function rounds(poisonOnly: boolean, count: number) {
    const timers = new FakeTimers();
    const store = await seeded([entry()]);
    for (let i = 1; i <= count; i += 1) await store.recordScan(queued(i), null);
    const base = healthyServer(timers);
    const { fetchImpl, seen } = fakeFetch((url, init, log) => {
      if (url !== BATCH_PATH) return base(url, init, log);
      const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events;
      return !poisonOnly || events.some((e) => e.eventId === 'q-0001') ? json({ error: 'invalid' }, 400) : base(url, init, log);
    });
    const controller = controllerFor(store, timers, fetchImpl);
    const perRound: number[] = [];
    const batches = () => seen.filter((s) => s.url === BATCH_PATH).length;
    await controller.start();
    perRound.push(batches());
    for (let round = 0; round < 24 && !(poisonOnly && store.queue.size === 1); round += 1) {
      const before = batches();
      await controller.tick();
      perRound.push(batches() - before);
    }
    controller.stop();
    return { store, perRound };
  }

  it('every answer 400: at most 8 upload requests per round and no event is lost', async () => {
    const { store, perRound } = await rounds(false, 200);
    assert.ok(perRound.every((n) => n <= 8), `requests per round: ${perRound.join(',')}`);
    assert.ok(perRound[0] > 0);
    assert.equal(store.queue.size, 200);
  });

  it('one poison event among good ones: rounds stay within 8 requests, the good events go, the poison stays', async () => {
    const { store, perRound } = await rounds(true, 200);
    assert.ok(perRound.every((n) => n <= 8), `requests per round: ${perRound.join(',')}`);
    assert.deepEqual([...store.queue.keys()], ['q-0001']);
  });
});

describe('round 3 ruling 5: Retry-After as an HTTP date', () => {
  const at = (ms: number) => ({ store: undefined as MemoryDoorStore | undefined, now: () => ms });

  it('a date in the future is honoured on the list route and on the upload', async () => {
    const date = new Date(T0 + 90_000).toUTCString();
    const { fetchImpl } = fakeFetch(() => json({}, 429, { 'Retry-After': date }));
    const store = await seeded([entry()]);
    assert.deepEqual(await pullList({ store, fetchImpl, now: at(T0).now }, UID), { kind: 'rate-limited', retryAfterMs: 90_000 });
    await store.recordScan(queued(1), null);
    assert.deepEqual(await uploadQueue({ store, fetchImpl, now: at(T0).now }, 'door-1'), { kind: 'rate-limited', sent: 0, retryAfterMs: 90_000 });
  });

  it('an unparseable value gives the same wait as no header at all', async () => {
    const store = await seeded([entry()]);
    const none = await pullList({ store, fetchImpl: fakeFetch(() => json({}, 429)).fetchImpl, now: () => T0 }, UID);
    const junk = await pullList({ store, fetchImpl: fakeFetch(() => json({}, 429, { 'Retry-After': 'soon, please' })).fetchImpl, now: () => T0 }, UID);
    assert.equal(none.kind, 'rate-limited');
    assert.deepEqual(junk, none);
    assert.ok(none.kind === 'rate-limited' && none.retryAfterMs > 0);
  });
});

describe('round 3 ruling 6: IndexedDB cannot open', () => {
  class BrokenStore implements DoorLocalStore {
    private fail(): never {
      throw new StoreError('unavailable');
    }
    readMeta = async () => this.fail();
    writeMeta = async () => this.fail();
    getEntry = async () => this.fail();
    applyList = async () => this.fail();
    recordScan = async () => this.fail();
    markAdmitted = async () => this.fail();
    markedDays = async () => this.fail();
    retiredParams = async () => this.fail();
    raiseHighWater = async () => this.fail();
    setSignedOut = async () => this.fail();
    queuedScans = async () => this.fail();
    queueSize = async () => this.fail();
    removeScans = async () => this.fail();
    wipeList = async () => this.fail();
    readDeviceId = async () => this.fail();
    writeDeviceId = async () => this.fail();
  }

  it('every online scan, before and after rounds of sync, is decided by the server', async () => {
    const timers = new FakeTimers();
    const answers = [200, 409, 200, 409, 200, 409];
    let calls = 0;
    let down = false;
    const { fetchImpl } = fakeFetch((url) => {
      if (down) throw new TypeError('network down');
      if (url !== '/api/admin/checkin') return json(manifest(timers.now));
      const status = answers[calls % answers.length];
      calls += 1;
      return status === 200
        ? json({ success: true, firstAdmission: true, serverNow: iso(timers.now), ticket: { day: '2027-09-23' } })
        : json({ success: false, code: 'already-checked-in' }, 409);
    });
    const controller = controllerFor(new BrokenStore() as unknown as MemoryDoorStore, timers, fetchImpl); // the stand-in implements the whole store interface
    await controller.start();
    // The phone first drops into offline mode (server unreachable); with no usable store it cannot
    // decide, and when the server is back every scan must still be put to it, never to the store.
    down = true;
    await controller.scan(REF);
    down = false;
    const statuses: unknown[] = [];
    for (let i = 0; i < 6; i += 1) {
      const outcome = await controller.scan(REF);
      statuses.push(outcome.via === 'online' && outcome.status);
      await timers.advance(10 * 60_000); // sync rounds run between scans and fail on storage
    }
    controller.stop();
    assert.deepEqual(statuses, [200, 409, 200, 409, 200, 409]);
    assert.equal(calls, 6, 'each scan asked the server');
    assert.equal(controller.getState().storageFailure, 'unavailable');
  });
});

describe('round 3 ruling 7: a phone clock more than 24 hours off', () => {
  it('no list yet: the full list is not polled faster than the normal schedule with backoff', async () => {
    const timers = new FakeTimers();
    const { fetchImpl, seen } = fakeFetch((url) => (url.startsWith(MANIFEST_PATH) ? json(manifest(timers.now + 2 * 24 * HOUR)) : json({})));
    const controller = controllerFor(new MemoryDoorStore(), timers, fetchImpl);
    await controller.start();
    await timers.advance(HOUR);
    controller.stop();
    const fulls = seen.filter((s) => s.url.startsWith(MANIFEST_PATH) && !s.url.includes('since=')).length;
    assert.ok(fulls >= 1 && fulls <= 6, `${fulls} full-list requests in one hour`);
    assert.equal(controller.getState().clockWarning, true);
  });
});

describe('round 3 ruling 8: sign-in-needed is cleared only by a successful list pull', () => {
  it('an empty queue and an offline upload leave it set; the next good pull clears it', async () => {
    const timers = new FakeTimers();
    let list: 'unauthorized' | 'down' | 'ok' = 'unauthorized';
    let uploadUp = true;
    const base = healthyServer(timers);
    const { fetchImpl } = fakeFetch((url, init, seen) => {
      if (url.startsWith(MANIFEST_PATH)) {
        if (list === 'unauthorized') return json({}, 401);
        if (list === 'down') throw new TypeError('network down');
      }
      if (url === BATCH_PATH && !uploadUp) throw new TypeError('network down');
      return base(url, init, seen);
    });
    const store = await seeded([entry()]);
    const controller = controllerFor(store, timers, fetchImpl);
    await controller.start();
    assert.equal(controller.getState().signInNeeded, true);
    list = 'down';
    await controller.tick(); // empty queue, list unreachable
    assert.equal(controller.getState().signInNeeded, true);
    await store.recordScan(queued(1), null);
    uploadUp = false;
    await controller.tick(); // queued scan, upload and list both unreachable
    assert.equal(controller.getState().signInNeeded, true);
    uploadUp = true;
    await controller.tick(); // the upload goes through, the list is still unreachable
    assert.equal(await store.queueSize(), 0);
    assert.equal(controller.getState().signInNeeded, true, 'a good upload alone does not prove the session');
    list = 'ok';
    await controller.tick();
    assert.equal(controller.getState().signInNeeded, false);
    controller.stop();
  });
});

describe('round 3 ruling 9: an offline answer carries the offline flag', () => {
  const codes: Extract<OfflineScanResult, { kind: 'refused' }>['code'][] = [
    'not-on-device',
    'void',
    'test_ticket',
    'unpaid',
    'already-checked-in',
    'not_show_day',
    'wrong_day',
    'offline-expired',
  ];

  it('every refusal code, cannot-decide and storage-failed shown as a banner result carries offline: true', () => {
    const results: OfflineScanResult[] = [...codes.map((code) => ({ kind: 'refused' as const, code })), { kind: 'cannot-decide' }, { kind: 'storage-failed', failure: 'quota' }];
    for (const result of results) {
      const banner = bannerResultFor({ via: 'offline', result });
      assert.ok(!banner.success && banner.offline === true && banner.error.length > 0, JSON.stringify(result));
    }
  });

  it('an offline admission carries the day; an online refusal does not carry the flag', async () => {
    const admitted = bannerResultFor({ via: 'offline', result: { kind: 'admitted', day: '2027-09-23', ticketType: 'weekend', firstAdmission: true } });
    assert.ok(admitted.success && admitted.offline?.day === '2027-09-23');
    const online = bannerResultFor({ via: 'online', status: 409, body: { success: false, error: 'Already checked in' } });
    assert.ok(!online.success && online.offline === undefined);
  });

  it('a real offline refusal from the controller (second scan, server unreachable) shows the flag', async () => {
    const store = await seeded([entry()]);
    const { fetchImpl } = fakeFetch(() => {
      throw new TypeError('network down');
    });
    const controller = controllerFor(store, new FakeTimers(), fetchImpl);
    assert.equal((await controller.scan(REF)).via, 'offline');
    const second = await controller.scan(REF);
    const banner = bannerResultFor(second);
    assert.ok(!banner.success && banner.offline === true);
  });
});
