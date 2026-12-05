// Independent QA rows for Scanner v1 (offline-door-checkin F7 rebuild), written from
// goldens/scanner-v1-vectors.md (SV01-SV41) and the decision table in goldens/interfaces.md only,
// not from the dev's code. Every row here needs no store method name beyond the v1 META keys the
// golden itself names (`lastSeenMs`, `listDay`); anything that needs a store name (failure
// injection, in-flight hooks, offlineOffDay, the signed-out marker) waits for the architect's
// "Store interface" table and goes through one adapter in a later commit.
//
// Rows flagged PENDING_DEV are expected red until the dev's v1 head arrives; node:test reports them
// as todo. Removing the flag is the one-line change that turns them on.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { scanOffline } from './offline-scan';
import type { DoorMark, StoredListMeta } from './store';
import { BATCH_PATH, uploadQueue } from './sync';
import { entry, fakeFetch, independent, json, meta, queued, T0, UID } from './scanner-test-kit';
import { MemoryDoorStore } from './memory-store.test-helper';

const PENDING_DEV = { todo: 'awaiting the dev v1 head' };

const REF_A = 'SAOC-2027-ABCDEFGHJKMN';
const REF_B = 'SAOC-2027-BBCDEFGHJKMN';
const kA = independent(REF_A, 'x').k;
const kB = independent(REF_B, 'x').k;

const DAY24 = '2027-09-24';
const DAY25 = '2027-09-25';

/** SAST wall time (UTC+2) to epoch ms. */
const sast = (day: string, hms: string): number => Date.parse(`${day}T${hms}+02:00`);

// ---- adapter: the only place that touches stand-in fields or v1 META keys ----
// The v1 META key `lastSeenMs` is named by interfaces.md R2; StoredListMeta gains it as a required
// field in the rebuild, so the cast below is only for the pre-rebuild type.
type V1Meta = StoredListMeta & { lastSeenMs: number };

function metaV1(syncAtMs: number, listDay: string, over: Partial<V1Meta> = {}): StoredListMeta {
  const base = meta(syncAtMs, { listDay, ...over });
  return { ...base, lastSeenMs: over.lastSeenMs ?? syncAtMs } as StoredListMeta; // lastSeenMs is a v1 field
}

async function listAt(day: string, hms: string, entries = [entry({ k: kA, t: 'weekend' }), entry({ k: kB, t: 'general' })], over: Partial<V1Meta> = {}) {
  const store = new MemoryDoorStore();
  const syncAt = sast(day, hms);
  await store.applyList(metaV1(syncAt, day, { excludedDaysByType: { weekend: [] }, ...over }), entries, true);
  return { store, syncAt };
}

const lastSeenOf = (store: MemoryDoorStore): number | undefined => (store.meta as V1Meta | null)?.lastSeenMs; // v1 field
const queueRows = (store: MemoryDoorStore) => [...store.queue.values()].map((r) => [r.k, r.outcome, r.day]);
const markIds = (store: MemoryDoorStore) => [...store.marks.keys()].sort();

function addMark(store: MemoryDoorStore, k: string, day: string): void {
  const mark: DoorMark = { id: `${k}|${day}`, k, day };
  store.marks.set(mark.id, mark);
}

let ids = 0;
function offlineScan(store: MemoryDoorStore, ref: string, phoneNowMs: number) {
  ids += 1;
  return scanOffline({ store, rawScan: ref, eventId: `v1-${ids}`, phoneNowMs, sessionUid: UID });
}

describe('SV01-SV02 basic offline admission, same-day rescan, reload (R3, O9, O10)', () => {
  it('SV01: admit, then the same ticket is already-checked-in; queue, mark and lastSeenMs are exact', PENDING_DEV, async () => {
    const { store } = await listAt(DAY24, '09:00:00');
    const first = await offlineScan(store, REF_A, sast(DAY24, '10:00:00'));
    const second = await offlineScan(store, REF_A, sast(DAY24, '10:01:00'));
    assert.deepEqual(first, { kind: 'admitted', day: DAY24, ticketType: 'weekend', firstAdmission: true });
    assert.deepEqual(second, { kind: 'refused', code: 'already-checked-in' });
    assert.deepEqual(queueRows(store), [[kA, 'admit', DAY24], [kA, 'already-checked-in', null]]);
    assert.deepEqual(markIds(store), [`${kA}|${DAY24}`]);
    assert.equal(lastSeenOf(store), sast(DAY24, '10:00:00'));
  });

  it('SV02: a rescan after a reload (same store, nothing in memory) is still already-checked-in, marks unchanged', PENDING_DEV, async () => {
    const { store } = await listAt(DAY24, '09:00:00');
    await offlineScan(store, REF_A, sast(DAY24, '10:00:00'));
    const before = markIds(store);
    const again = await offlineScan(store, REF_A, sast(DAY24, '10:02:00'));
    assert.deepEqual(again, { kind: 'refused', code: 'already-checked-in' });
    assert.deepEqual(markIds(store), before);
  });
});

describe('SV07-SV08 a list never decides across 00:00 (R5, O5)', () => {
  it('SV07: grant 22:00Z; 23:59:59 admits, 00:00:01 refuses offline-expired and queues the audit row', PENDING_DEV, async () => {
    const { store } = await listAt(DAY24, '23:00:00', undefined, { grantExpiresAt: '2027-09-24T22:00:00.000Z' });
    const a = await offlineScan(store, REF_A, sast(DAY24, '23:59:59'));
    const b = await offlineScan(store, REF_B, sast(DAY25, '00:00:01'));
    assert.equal(a.kind, 'admitted');
    assert.deepEqual(b, { kind: 'refused', code: 'offline-expired' });
    assert.deepEqual(queueRows(store), [[kA, 'admit', DAY24], [kB, 'offline-expired', null]]);
  });

  it('SV08: a list fetched at 00:30 SAST runs to 02:00 and admits on its own day (the 25th)', PENDING_DEV, async () => {
    const { store } = await listAt(DAY25, '00:30:00', undefined, { grantExpiresAt: '2027-09-25T00:00:00.000Z' });
    const a = await offlineScan(store, REF_A, sast(DAY25, '01:59:00'));
    const b = await offlineScan(store, REF_B, sast(DAY25, '02:00:01'));
    assert.deepEqual(a, { kind: 'admitted', day: DAY25, ticketType: 'weekend', firstAdmission: true });
    assert.deepEqual(b, { kind: 'refused', code: 'offline-expired' });
  });

  it('O5: past 00:00 on the list day but inside the grant is cannot-decide and writes nothing', PENDING_DEV, async () => {
    const { store } = await listAt(DAY24, '23:00:00', undefined, { grantExpiresAt: '2027-09-25T05:00:00.000Z' });
    const result = await offlineScan(store, REF_A, sast(DAY25, '00:10:00'));
    assert.deepEqual(result, { kind: 'cannot-decide' });
    assert.deepEqual(queueRows(store), []);
    assert.deepEqual(markIds(store), []);
  });
});

describe('SV15-SV17 the clock: one comparison, only a pull and an admission write lastSeenMs (R2, O4)', () => {
  it('SV15: a clock set back 30 min below lastSeenMs is cannot-decide; set back 4 min it admits', PENDING_DEV, async () => {
    const { store } = await listAt(DAY24, '14:00:00');
    await offlineScan(store, REF_A, sast(DAY24, '15:00:00'));
    const seen = lastSeenOf(store);
    const back30 = await offlineScan(store, REF_B, sast(DAY24, '14:31:00'));
    assert.deepEqual(back30, { kind: 'cannot-decide' });
    assert.equal(lastSeenOf(store), seen, 'a refusal never writes lastSeenMs');
    assert.deepEqual(queueRows(store), [[kA, 'admit', DAY24]]);
    const back4 = await offlineScan(store, REF_B, sast(DAY24, '14:56:00'));
    assert.equal(back4.kind, 'admitted');
  });

  it('SV16 (accepted RR3): a clock set back before any admission since the pull still admits', PENDING_DEV, async () => {
    const { store } = await listAt(DAY24, '14:00:00');
    const result = await offlineScan(store, REF_A, sast(DAY24, '14:10:00'));
    assert.deepEqual(result, { kind: 'admitted', day: DAY24, ticketType: 'weekend', firstAdmission: true });
  });

  it('SV17: a clock 12 h ahead is offline-expired without moving lastSeenMs; corrected, the same ticket admits', PENDING_DEV, async () => {
    const { store, syncAt } = await listAt(DAY24, '10:00:00');
    const ahead = await offlineScan(store, REF_A, sast(DAY24, '22:00:00'));
    assert.deepEqual(ahead, { kind: 'refused', code: 'offline-expired' });
    assert.equal(lastSeenOf(store), syncAt);
    const corrected = await offlineScan(store, REF_A, sast(DAY24, '10:30:00'));
    assert.equal(corrected.kind, 'admitted');
  });
});

describe('SV23 incomplete list (rule a)', () => {
  it('a listed ticket is admitted, an absent one is cannot-decide and queues nothing', async () => {
    const store = new MemoryDoorStore();
    const syncAt = sast(DAY24, '09:00:00');
    await store.applyList(metaV1(syncAt, DAY24, { complete: false, excludedDaysByType: { weekend: [] } }), [entry({ k: kA, t: 'weekend' })], true);
    assert.equal((await offlineScan(store, REF_A, sast(DAY24, '10:00:00'))).kind, 'admitted');
    assert.deepEqual(await offlineScan(store, REF_B, sast(DAY24, '10:01:00')), { kind: 'cannot-decide' });
    assert.deepEqual(queueRows(store), [[kA, 'admit', DAY24]]);
  });
});

describe('SV40-SV41 marks survive a replace and are pruned after 7 days (R3, RR9)', () => {
  it('SV40: a once-only ticket marked on the 23rd is refused on the 25th from a fresh full list (RR9)', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    addMark(store, kB, '2027-09-23');
    await store.applyList(metaV1(sast(DAY25, '08:00:00'), DAY25), [entry({ k: kB, t: 'general' })], true);
    const result = await offlineScan(store, REF_B, sast(DAY25, '09:00:00'));
    assert.deepEqual(result, { kind: 'refused', code: 'already-checked-in' });
  });

  it('SV41: a multi-day ticket marked on the 24th admits on the 25th; the full apply prunes only marks older than 7 days', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    addMark(store, kA, DAY24);
    addMark(store, 'x'.repeat(64), '2027-09-10');
    addMark(store, 'y'.repeat(64), '2027-09-17');
    await store.applyList(metaV1(sast(DAY25, '08:00:00'), DAY25, { excludedDaysByType: { weekend: [] } }), [entry({ k: kA, t: 'weekend' })], true);
    assert.deepEqual(markIds(store), [`${kA}|${DAY24}`, `${'y'.repeat(64)}|2027-09-17`].sort());
    const result = await offlineScan(store, REF_A, sast(DAY25, '09:00:00'));
    assert.deepEqual(result, { kind: 'admitted', day: DAY25, ticketType: 'weekend', firstAdmission: false });
  });
});

// ---- R6 upload rounds (SV33-SV35) ----
function batchRoute(poison: ReadonlySet<string>, sizes: string[][] = []) {
  return fakeFetch((url, init) => {
    assert.equal(url, BATCH_PATH);
    const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events.map((e) => e.eventId);
    sizes.push(events);
    if (events.some((id) => poison.has(id))) return json({ code: 'bad' }, 400);
    return json({ results: events.map((eventId) => ({ eventId, recorded: true, conflict: null })) });
  });
}

async function seedQueue(store: MemoryDoorStore, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    const row = queued(i, { eventId: `e${i}` });
    store.queue.set(row.eventId, row);
    ids.push(row.eventId);
  }
  return ids;
}

const idsOf = (store: MemoryDoorStore) => [...store.queue.keys()].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));

describe('SV33 acknowledgement rules (R6)', () => {
  it('a bare id acknowledges nothing; a decided result removes exactly its id; a 5xx body acknowledges what it names', async () => {
    const store = new MemoryDoorStore();
    await seedQueue(store, 3);
    const deps = (handler: Parameters<typeof fakeFetch>[0]) => ({ store, fetchImpl: fakeFetch(handler).fetchImpl, now: () => T0 });
    await uploadQueue(deps(() => json({ results: [{ eventId: 'e1' }] })), 'door-1');
    assert.deepEqual(idsOf(store), ['e1', 'e2', 'e3']);
    await uploadQueue(
      deps(() => json({ results: [{ eventId: 'e1', recorded: false, conflict: 'already-applied' }, { eventId: 'e2', recorded: true, conflict: null }, { eventId: 'not-sent', recorded: true, conflict: null }] })),
      'door-1'
    );
    assert.deepEqual(idsOf(store), ['e3']);
    await uploadQueue(deps(() => json({ code: 'infra-error', results: [{ eventId: 'e3', recorded: true, conflict: null }] }, 500)), 'door-1');
    assert.deepEqual(idsOf(store), []);
  });
});

describe('SV34-SV35 poison isolation without starvation (R6)', () => {
  it('SV34: five events, e3 poison: the exact eight requests, e3 alone left, and the next round sends nothing', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    await seedQueue(store, 5);
    const sizes: string[][] = [];
    const { fetchImpl } = batchRoute(new Set(['e3']), sizes);
    const rejected = new Set<string>();
    await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1', rejected);
    assert.deepEqual(sizes, [['e1', 'e2', 'e3', 'e4', 'e5'], ['e1'], ['e2', 'e3'], ['e2'], ['e3', 'e4'], ['e3'], ['e4'], ['e5']]);
    assert.deepEqual(idsOf(store), ['e3']);
    const next: string[][] = [];
    await uploadQueue({ store, fetchImpl: batchRoute(new Set(['e3']), next).fetchImpl, now: () => T0 }, 'door-1', rejected);
    assert.deepEqual(next, [], 'a session-rejected event is not re-sent');
  });

  it('SV34 after a reload (empty rejected set): e3 is tried twice, rejected again, and stays queued', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    await seedQueue(store, 1);
    store.queue.clear();
    store.queue.set('e3', queued(3, { eventId: 'e3' }));
    const sizes: string[][] = [];
    await uploadQueue({ store, fetchImpl: batchRoute(new Set(['e3']), sizes).fetchImpl, now: () => T0 }, 'door-1', new Set());
    assert.deepEqual(sizes, [['e3'], ['e3']]);
    assert.deepEqual(idsOf(store), ['e3']);
  });

  it('SV35: 200 events, e1 poison: round 1 is exactly eight requests (200, 1, 1, 2, 4, 8, 16, 32 sized) and removes 63', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    await seedQueue(store, 200);
    const sizes: string[][] = [];
    const rejected = new Set<string>();
    const { fetchImpl } = batchRoute(new Set(['e1']), sizes);
    await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1', rejected);
    assert.deepEqual(sizes.map((s) => s.length), [200, 1, 1, 2, 4, 8, 16, 32]);
    assert.deepEqual(sizes[2], ['e2']);
    assert.deepEqual(sizes[3], ['e3', 'e4']);
    assert.equal(store.queue.size, 137, 'e1 and e65..e200 remain');
    const second: string[][] = [];
    await uploadQueue({ store, fetchImpl: batchRoute(new Set(['e1']), second).fetchImpl, now: () => T0 }, 'door-1', rejected);
    assert.equal(second.length, 1);
    assert.equal(second[0]?.length, 136, 'round 2 sends e65..e200 in one batch; e1 is skipped');
    assert.deepEqual(idsOf(store), ['e1']);
  });
});
