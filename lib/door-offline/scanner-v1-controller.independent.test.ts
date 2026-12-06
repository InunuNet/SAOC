// Independent QA rows for Scanner v1, controller / sync / sign-out level (SV03-SV06, SV09-SV14,
// SV18-SV22, SV21b, SV24-SV32, SV36-SV39, accepted risks RR1-RR10, decision-table exits no vector
// reaches). Written from goldens/scanner-v1-vectors.md and the "Store interface (binding names)" and
// decision table in goldens/interfaces.md only. Store failures are injected on the binding method
// names only, through `intercept` and `v1` in scanner-test-kit.ts (the one adapter).
//
// Every row is PENDING_DEV (todo) until the dev's v1 head arrives; removing the flag turns it on.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FakeFirestore } from '@/lib/checkin-testing/fake-firestore.test-helper';
import { checkInTestTicket } from '@/lib/checkin-testing/test-checkin';

import { stopAllDoorControllers } from './controller';
import { MemoryDoorStore } from './memory-store.test-helper';
import { scanOffline } from './offline-scan';
import {
  FakeTimers, SALT2, UID, applyAt, controllerFor, entry, fakeFetch, intercept, json, keyUnder, manifest, metaAt, queued, sast, settle, settleUntil, v1,
  independent, T0, type Handler, type Seen,
} from './scanner-test-kit';
import { StoreError } from './store';
import { wipeDoorPhoneOnSignOut } from './sign-out';
import { BATCH_PATH, MANIFEST_PATH, backoffDelayMs, uploadQueue } from './sync';

const PENDING_DEV = {};
const CHECKIN = '/api/admin/checkin';

const REF_A = 'SAOC-2027-ABCDEFGHJKMN';
const REF_B = 'SAOC-2027-BBCDEFGHJKMN';
const kA = independent(REF_A, 'x').k;
const kB = independent(REF_B, 'x').k;
const D24 = '2027-09-24';
const D25 = '2027-09-25';
const MIN = 60_000;

const listAB = () => [entry({ k: kA, t: 'weekend' }), entry({ k: kB, t: 'general' })];
const admitBody = (day: string) => ({ success: true, firstAdmission: true, serverNow: new Date(T0).toISOString(), ticket: { day } });
const netDown: Handler = () => {
  throw new TypeError('network down');
};
const urls = (seen: Seen[], prefix: string) => seen.filter((s) => s.url.startsWith(prefix));
const queueRows = (store: MemoryDoorStore) => [...store.queue.values()].map((r) => [r.k, r.outcome, r.day]);
const markIds = (store: MemoryDoorStore) => [...store.marks.keys()].sort();

/** A store seeded with one full list applied at `day hms` (the grant, lastSeenMs, listDay follow the fixture rule). */
async function seededAt(day: string, hms: string, entries = listAB(), over: Parameters<typeof applyAt>[3] = {}) {
  const store = new MemoryDoorStore();
  await applyAt(store, sast(day, hms), entries, over);
  return store;
}

/** The delta that keeps the list as it is, served at the fake clock. */
const quietDelta = (timers: FakeTimers, over: Record<string, unknown> = {}) => manifest(timers.now, { full: false, entries: [], ...over });

function doorOn(store: MemoryDoorStore, nowMs: number, opts: { via?: MemoryDoorStore; uid?: string; handler?: Handler } = {}) {
  const timers = new FakeTimers();
  timers.now = nowMs;
  const route: { handler: Handler } = { handler: opts.handler ?? netDown };
  const { fetchImpl, seen } = fakeFetch((url, init, all) => route.handler(url, init, all));
  const controller = controllerFor(opts.via ?? store, timers, fetchImpl, opts.uid ?? UID);
  return { store, timers, route, seen, controller };
}

/** Routes by URL; anything not given fails like a dead network. */
function routes(map: { manifest?: Handler; batch?: Handler; checkin?: Handler }): Handler {
  return (url, init, seen) => {
    if (url.startsWith(MANIFEST_PATH)) return (map.manifest ?? netDown)(url, init, seen);
    if (url === BATCH_PATH) return (map.batch ?? netDown)(url, init, seen);
    if (url === CHECKIN) return (map.checkin ?? netDown)(url, init, seen);
    return netDown(url, init, seen);
  };
}

function offlineResult(outcome: Awaited<ReturnType<ReturnType<typeof controllerFor>['scan']>>) {
  if (outcome.via !== 'offline') assert.fail(`expected an offline decision, got via ${outcome.via}`);
  return outcome.result;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------------------------
describe('SV03-SV06 online admission, queue check before an online scan (R3, R4)', () => {
  it('SV03: online admit, network drops, offline rescan before any delta is already-checked-in; entries never written by a scan', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00', [entry({ k: kA, t: 'weekend', c: [] })]);
    const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json(quietDelta(door.timers)), checkin: () => json(admitBody(D24)) }) });
    await door.controller.start();
    const first = await door.controller.scan(REF_A);
    assert.equal(first.via, 'online');
    door.route.handler = netDown;
    door.timers.now = sast(D24, '10:01:00');
    const second = await door.controller.scan(REF_A);
    assert.deepEqual(offlineResult(second), { kind: 'refused', code: 'already-checked-in' });
    assert.deepEqual(markIds(store), [`${kA}|${D24}`]);
    assert.deepEqual(store.entries.get(kA)?.c, []);
  });

  it('SV03b: a door-test ticket admitted online by the real test path carries its day, so an offline rescan is already-checked-in', PENDING_DEV, async () => {
    const REF_T = 'TEST-2027-ABCDEFGHJKMN';
    const db = new FakeFirestore();
    db.seed('doorTestTickets', 'ticket1', {
      bookingRef: REF_T, env: 'beta', ticketType: 'weekend', chosenDay: null, attendeeName: 'Test Person',
      status: 'paid', checkIns: null, checkedInAt: null,
    });
    const window = { startDate: new Date('2027-09-23T00:00:00+02:00'), endDate: new Date('2027-09-26T23:59:59+02:00') };
    const result = await checkInTestTicket(REF_T, 'beta', new Date(sast(D24, '10:00:00')), {
      db: db.asFirestore(),
      getContext: async () => ({ window, daySelectionTypes: [], excludedDaysByType: {} }),
      readTesting: async () => ({ on: true, startedAt: new Date('2027-09-24T09:00:00+02:00'), endsAt: new Date('2027-09-25T09:00:00+02:00') }),
    });
    assert.ok(result.ok);
    // The body exactly as handleTestScan in app/api/admin/checkin/route.ts builds it.
    const body = { success: true, test: true, ticket: result.ticket, firstAdmission: result.firstAdmission };
    const kT = independent(REF_T, 'x').k;
    const store = await seededAt(D24, '09:00:00', [entry({ k: kT, t: 'weekend', c: [] })]);
    const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json(quietDelta(door.timers)), checkin: () => json(body) }) });
    await door.controller.start();
    assert.equal((await door.controller.scan(REF_T)).via, 'online');
    door.route.handler = netDown;
    door.timers.now = sast(D24, '10:01:00');
    assert.deepEqual(offlineResult(await door.controller.scan(REF_T)), { kind: 'refused', code: 'already-checked-in' });
    assert.deepEqual(markIds(store), [`${kT}|${D24}`]);
  });

  it('SV04: a delta prepared before an online admission is applied after it; the mark survives the apply', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00', [entry({ k: kA, t: 'weekend', c: [] })]);
    const gate = deferred<Response>();
    const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => gate.promise, checkin: () => json(admitBody(D24)) }) });
    const tick = door.controller.tick();
    await settle();
    await door.controller.scan(REF_A);
    gate.resolve(json(manifest(sast(D24, '10:00:00'), { full: false, entries: [entry({ k: kA, t: 'weekend', c: [] })] })));
    await tick;
    door.route.handler = netDown;
    door.timers.now = sast(D24, '10:02:00');
    const again = await door.controller.scan(REF_A);
    assert.deepEqual(offlineResult(again), { kind: 'refused', code: 'already-checked-in' });
    assert.ok(markIds(store).includes(`${kA}|${D24}`));
  });

  it('SV05: a queued offline admission, then a scan after the pull works again: answered from the queue, no request to the checkin route', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const door = doorOn(store, sast(D24, '10:00:00'));
    await door.controller.start();
    assert.deepEqual(offlineResult(await door.controller.scan(REF_A)), { kind: 'admitted', day: D24, ticketType: 'weekend', firstAdmission: true });
    door.timers.now = sast(D24, '10:05:00');
    door.route.handler = routes({ batch: () => json({ code: 'x' }, 503), manifest: () => json(quietDelta(door.timers)) });
    await door.controller.tick();
    assert.equal(door.controller.getState().mode, 'online');
    door.timers.now = sast(D24, '10:06:00');
    const before = urls(door.seen, CHECKIN).length;
    const again = await door.controller.scan(REF_A);
    assert.deepEqual(again, { via: 'offline', result: { kind: 'refused', code: 'already-checked-in' } });
    assert.equal(urls(door.seen, CHECKIN).length, before, 'no request to the checkin route');
    assert.deepEqual(queueRows(store), [[kA, 'admit', D24]]);
  });

  it('SV06: a multi-day ticket just after midnight is not refused by yesterday: the queue check is skipped and the POST goes out', PENDING_DEV, async () => {
    const store = await seededAt(D24, '23:50:00');
    const door = doorOn(store, sast(D24, '23:55:00'));
    await door.controller.start();
    await door.controller.scan(REF_A);
    door.timers.now = sast(D24, '23:58:00');
    door.route.handler = routes({ batch: () => json({ code: 'x' }, 503), manifest: () => json(quietDelta(door.timers)) });
    await door.controller.tick();
    door.timers.now = sast(D25, '00:00:30');
    door.route.handler = routes({ checkin: () => json(admitBody(D25)) });
    const outcome = await door.controller.scan(REF_A);
    assert.equal(outcome.via, 'online');
    assert.deepEqual(markIds(store), [`${kA}|${D24}`, `${kA}|${D25}`].sort());
    assert.equal(store.queue.size, 1, 'the queue is unchanged');
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV09 a delta of another day is discarded and replaced by one full pull (R5)', () => {
  it('stale offset 0, phone 10 s slow: two manifest requests, the second without since; offset becomes +10500 (request midpoint); scan A admits for the 25th', PENDING_DEV, async () => {
    const t = Date.parse('2027-09-24T21:59:59.900Z');
    const store = new MemoryDoorStore();
    await applyAt(store, t, listAB(), { clockOffsetMs: 0 });
    const door = doorOn(store, Date.parse('2027-09-24T21:59:55.000Z'));
    const asks: string[] = [];
    door.route.handler = routes({
      manifest: (url) => {
        asks.push(url);
        if (url.includes('since=')) return json(manifest(Date.parse('2027-09-24T22:00:05.000Z'), { full: false, entries: [] }));
        door.timers.now = Date.parse('2027-09-24T21:59:56.000Z');
        return json(manifest(Date.parse('2027-09-24T22:00:06.000Z'), { full: true, entries: listAB() }));
      },
    });
    await door.controller.start();
    assert.equal(asks.length, 2);
    assert.ok(asks[0]?.includes('since='));
    assert.ok(!asks[1]?.includes('since='));
    const state = await v1(store).readState();
    assert.equal(state.meta?.listDay, D25);
    assert.equal(state.meta?.clockOffsetMs, 10_500, 'interfaces.md R2 (lines 394-405): offset = round(serverNow - (requestStart + responseEnd) / 2); request 21:59:55 to 21:59:56 against serverNow 22:00:06 gives +10500 (SV09)');
    assert.equal(state.meta?.lastSeenMs, Date.parse('2027-09-24T22:00:06.000Z'));
    assert.equal(state.meta?.grantExpiresAt, '2027-09-25T00:00:00.000Z');
    door.route.handler = netDown;
    door.timers.now = Date.parse('2027-09-24T22:00:00.000Z');
    assert.deepEqual(offlineResult(await door.controller.scan(REF_A)), { kind: 'admitted', day: D25, ticketType: 'weekend', firstAdmission: true });
  });
});

describe('R5 the stored grant never outlives the list day', () => {
  it('a full list pulled at 21:00 SAST with a server grant at 03:00 the next day is stored with grantExpiresAt 00:00 SAST of the next day', async () => {
    const store = new MemoryDoorStore();
    const door = doorOn(store, sast(D24, '21:00:00'));
    door.route.handler = routes({ manifest: () => json(manifest(door.timers.now, { full: true, entries: listAB(), grantExpiresAt: new Date(sast(D24, '21:00:00') + 6 * 3_600_000).toISOString() })) });
    await door.controller.start();
    const state = await v1(store).readState();
    assert.equal(state.meta?.listDay, D24);
    assert.equal(state.meta?.grantExpiresAt, '2027-09-24T22:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV10-SV13 a parameter change blocks offline admission for that SAST day (R1)', () => {
  /** SV10 end state built from the store: P1 list, A admitted offline under P1, then a full list under P2 the same day. */
  async function saltChanged() {
    const store = await seededAt(D24, '09:00:00');
    const row = queued(1, { eventId: 'ev-a', k: kA, day: D24 });
    store.queue.set(row.eventId, row);
    await v1(store).markAdmitted(kA, D24);
    await applyAt(store, sast(D24, '10:01:00'), [entry({ k: keyUnder(REF_A, SALT2), t: 'weekend' }), entry({ k: keyUnder(REF_B, SALT2), t: 'general' })], { salt: SALT2 });
    return store;
  }

  it('SV10: after the same-day salt change both scans are cannot-decide, nothing queued by them, offlineOffDay and offlineOff set', PENDING_DEV, async () => {
    const store = await saltChanged();
    const door = doorOn(store, sast(D24, '10:05:00'));
    await door.controller.start();
    assert.deepEqual(offlineResult(await door.controller.scan(REF_A)), { kind: 'cannot-decide' });
    door.timers.now = sast(D24, '10:06:00');
    assert.deepEqual(offlineResult(await door.controller.scan(REF_B)), { kind: 'cannot-decide' });
    assert.equal((await v1(store).readState()).offlineOffDay, D24);
    assert.equal(store.queue.size, 1);
    assert.deepEqual(markIds(store), [`${kA}|${D24}`]);
  });

  it('SV10 via the sync loop: the delta with a new salt is discarded and one full request in the same round replaces the list', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const door = doorOn(store, sast(D24, '10:01:00'));
    const asks: string[] = [];
    door.route.handler = routes({
      manifest: (url) => {
        asks.push(url);
        return json(manifest(door.timers.now, { full: !url.includes('since='), salt: SALT2, entries: url.includes('since=') ? [] : listAB() }));
      },
    });
    await door.controller.start();
    assert.equal(asks.length, 2, 'one delta, one full, in the same round');
    assert.ok(!asks[1]?.includes('since='));
    assert.equal((await v1(store).readState()).offlineOffDay, D24);
  });

  it('SV11: a salt change on a later day does not block; B admits for the 25th and offlineOffDay stays absent', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    await v1(store).markAdmitted(kA, D24);
    await applyAt(store, sast(D25, '08:00:00'), [entry({ k: keyUnder(REF_B, SALT2), t: 'general' })], { salt: SALT2 });
    assert.equal((await v1(store).readState()).offlineOffDay, null);
    const result = await scanOffline({ store, rawScan: REF_B, eventId: 'sv11', phoneNowMs: sast(D25, '09:00:00'), sessionUid: UID });
    assert.deepEqual(result, { kind: 'admitted', day: D25, ticketType: 'general', firstAdmission: true });
  });

  it('SV12: salt change after a sign-out wipe the same day: cannot-decide, marker cleared, offlineOffDay set, queue row kept', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const row = queued(1, { eventId: 'ev-a', k: kA, day: D24 });
    store.queue.set(row.eventId, row);
    await v1(store).setSignedOut();
    await v1(store).wipeList();
    const outcome = await v1(store).applyList({
      meta: metaAt(sast(D24, '11:00:00'), { salt: SALT2 }),
      entries: [entry({ k: keyUnder(REF_A, SALT2), t: 'weekend' })],
      full: true,
      signedOutAtStart: true,
    });
    assert.equal(outcome, 'applied');
    const state = await v1(store).readState();
    assert.equal(state.signedOut, false);
    assert.equal(state.offlineOffDay, D24);
    assert.equal(store.queue.size, 1);
    const result = await scanOffline({ store, rawScan: REF_A, eventId: 'sv12', phoneNowMs: sast(D24, '11:05:00'), sessionUid: UID });
    assert.deepEqual(result, { kind: 'cannot-decide' });
  });

  it('SV13 (accepted RR1, pinned as behaviour): online after a salt change is the server decision; the POST is sent and its answer shown', PENDING_DEV, async () => {
    const store = await saltChanged();
    const door = doorOn(store, sast(D24, '10:10:00'), { handler: routes({ manifest: () => json(quietDelta(door.timers, { salt: SALT2 })), checkin: () => json(admitBody(D24)) }) });
    await door.controller.start();
    const outcome = await door.controller.scan(REF_A);
    assert.equal(outcome.via, 'online');
    assert.equal(urls(door.seen, CHECKIN).length, 1, 'the queue check derives kA2, finds no queued row, and sends');
    assert.equal(store.queue.size, 1, 'the old-key row stays and reconciles later (RR1)');
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV14 clock moved forward then corrected; a pull resets lastSeenMs (R2)', () => {
  it('A admits at a clock 3 h ahead; B at the corrected clock is cannot-decide with clockWarning; after a pull B admits', PENDING_DEV, async () => {
    const store = await seededAt(D24, '10:00:00');
    const door = doorOn(store, sast(D24, '13:05:00'));
    await door.controller.start();
    assert.equal(offlineResult(await door.controller.scan(REF_A)).kind, 'admitted');
    const seen = (await v1(store).readState()).meta?.lastSeenMs;
    assert.equal(seen, sast(D24, '13:05:00'));
    door.timers.now = sast(D24, '10:10:00');
    assert.deepEqual(offlineResult(await door.controller.scan(REF_B)), { kind: 'cannot-decide', clockWarning: true });
    assert.equal(door.controller.getState().clockWarning, true);
    assert.equal((await v1(store).readState()).meta?.lastSeenMs, seen, 'a refused scan never writes lastSeenMs');
    door.timers.now = sast(D24, '10:12:00');
    door.route.handler = routes({ batch: () => json({ results: [] }), manifest: () => json(quietDelta(door.timers)) });
    await door.controller.tick();
    assert.equal((await v1(store).readState()).meta?.lastSeenMs, sast(D24, '10:12:00'));
    assert.equal(door.controller.getState().clockWarning, false);
    door.route.handler = netDown;
    door.timers.now = sast(D24, '10:15:00');
    assert.equal(offlineResult(await door.controller.scan(REF_B)).kind, 'admitted');
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV18 an unusable clock offset backs off (R2)', () => {
  it('phone 3 days off: manifests are not applied; requests at 0, 120 and 360 s, none before 600 s, the next at 840 s', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    const door = doorOn(store, T0 + 3 * 24 * 60 * MIN);
    const times: number[] = [];
    door.route.handler = routes({
      manifest: () => {
        times.push(door.timers.now);
        return json(manifest(T0));
      },
    });
    await door.controller.start();
    await door.timers.advance(10 * MIN);
    const first = times[0] ?? 0;
    assert.deepEqual(times.map((t) => t - first).filter((t) => t <= 600_000), [0, 120_000, 360_000]);
    assert.equal((await v1(store).readState()).meta, null, 'nothing was stored');
    assert.equal(backoffDelayMs(1, false), 120_000);
    await door.timers.advance(4 * MIN);
    assert.ok(times.map((t) => t - first).includes(840_000));
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV19-SV22 write failures: nothing half-recorded, fail closed (R3, O11)', () => {
  it('SV19: the online mark fails (quota) but the off-day write lands: storageFailure quota, then after a reload both scans are cannot-decide', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const flaky = intercept(store, { markAdmitted: () => { throw new StoreError('quota'); } });
    const door = doorOn(store, sast(D24, '10:00:00'), { via: flaky, handler: routes({ manifest: () => json(quietDelta(door.timers)), checkin: () => json(admitBody(D24)) }) });
    await door.controller.start();
    const first = await door.controller.scan(REF_A);
    assert.equal(first.via, 'online');
    assert.equal(door.controller.getState().storageFailure, 'quota');
    const reloaded = doorOn(store, sast(D24, '10:05:00'));
    await reloaded.controller.start();
    assert.deepEqual(offlineResult(await reloaded.controller.scan(REF_A)), { kind: 'cannot-decide' });
    assert.deepEqual(offlineResult(await reloaded.controller.scan(REF_B)), { kind: 'cannot-decide' });
    assert.equal((await v1(store).readState()).offlineOffDay, D24);
    assert.deepEqual(markIds(store), []);
  });

  it('SV20 (accepted RR2): mark and off-day write both fail: same page stays cannot-decide; after a healthy reload A admits and its upload reconciles duplicate-admit', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const flaky = intercept(store, { markAdmitted: () => { throw new StoreError('quota'); }, setOfflineOffDay: () => { throw new StoreError('quota'); } });
    const door = doorOn(store, sast(D24, '10:00:00'), { via: flaky, handler: routes({ manifest: () => json(quietDelta(door.timers)), checkin: () => json(admitBody(D24)) }) });
    await door.controller.start();
    await door.controller.scan(REF_A);
    door.route.handler = netDown;
    door.timers.now = sast(D24, '10:01:00');
    assert.deepEqual(offlineResult(await door.controller.scan(REF_A)), { kind: 'cannot-decide' });
    const reloaded = doorOn(store, sast(D24, '10:10:00'));
    await reloaded.controller.start();
    assert.equal(offlineResult(await reloaded.controller.scan(REF_A)).kind, 'admitted');
    reloaded.route.handler = routes({
      manifest: () => json(quietDelta(reloaded.timers)),
      batch: (_u, init) => {
        const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events;
        return json({ results: events.map((e) => ({ eventId: e.eventId, recorded: true, conflict: 'duplicate-admit' })) });
      },
    });
    await reloaded.controller.tick();
    assert.equal(store.queue.size, 0, 'the duplicate-admit acknowledgement removes the row');
  });

  it('SV21: the decision transaction rejects (quota): storage-failed quota, queue, marks and lastSeenMs unchanged', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const before = (await v1(store).readState()).meta?.lastSeenMs;
    const flaky = intercept(store, { recordDecision: () => { throw new StoreError('quota'); } });
    const result = await scanOffline({ store: flaky, rawScan: REF_A, eventId: 'sv21', phoneNowMs: sast(D24, '10:00:00'), sessionUid: UID });
    assert.deepEqual(result, { kind: 'storage-failed', failure: 'quota' });
    assert.equal(store.queue.size, 0);
    assert.deepEqual(markIds(store), []);
    assert.equal((await v1(store).readState()).meta?.lastSeenMs, before);
  });

  it('SV21b: readState rejects during an offline decision: storage-failed, nothing queued', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const flaky = intercept(store, { readState: () => { throw new StoreError('unavailable'); } });
    const result = await scanOffline({ store: flaky, rawScan: REF_A, eventId: 'sv21b', phoneNowMs: sast(D24, '10:00:00'), sessionUid: UID });
    assert.equal(result.kind, 'storage-failed');
    assert.equal(store.queue.size, 0);
  });

  it('SV22: a delta applied between the read (O1) and the decision transaction (O7): cannot-decide, nothing written', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const racing = intercept(store, {
      recordDecision: async () => {
        await applyAt(store, sast(D24, '10:00:00'), [], { cursor: 'c-after' }, false);
      },
    });
    const result = await scanOffline({ store: racing, rawScan: REF_A, eventId: 'sv22', phoneNowMs: sast(D24, '10:00:00'), sessionUid: UID });
    assert.deepEqual(result, { kind: 'cannot-decide' });
    assert.equal(store.queue.size, 0);
    assert.deepEqual(markIds(store), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV24 two tabs race on one ticket (O7 transaction)', () => {
  it('exactly one admitted and one already-checked-in, one mark, one admit row', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const at = sast(D24, '10:00:00');
    const results = await Promise.all([
      scanOffline({ store, rawScan: REF_A, eventId: 'tab1', phoneNowMs: at, sessionUid: UID }),
      scanOffline({ store, rawScan: REF_A, eventId: 'tab2', phoneNowMs: at, sessionUid: UID }),
    ]);
    assert.deepEqual(results.map((r) => (r.kind === 'refused' ? r.code : r.kind)).sort(), ['admitted', 'already-checked-in']);
    assert.equal(markIds(store).length, 1);
    assert.equal([...store.queue.values()].filter((r) => r.outcome === 'admit').length, 1);
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV25-SV32 signed out (R7)', () => {
  async function withQueue() {
    const store = await seededAt(D24, '09:00:00');
    const row = queued(1, { eventId: 'ev-a', k: kA, day: D24 });
    store.queue.set(row.eventId, row);
    await v1(store).markAdmitted(kA, D24);
    return store;
  }

  it('SV25: 401 on the list pull: marker set, list gone, queue/marks/lastParams kept, nothing requested for 10 min, signInNeeded', PENDING_DEV, async () => {
    const store = await withQueue();
    const door = doorOn(store, sast(D24, '10:00:00'));
    door.route.handler = routes({ batch: () => json({ code: 'x' }, 503), manifest: () => json({ error: 'no' }, 401) });
    await door.controller.start();
    const state = await v1(store).readState();
    assert.equal(state.signedOut, true);
    assert.equal(state.meta, null);
    assert.equal(store.entries.size, 0);
    assert.equal(store.queue.size, 1);
    assert.deepEqual(markIds(store), [`${kA}|${D24}`]);
    assert.equal(door.controller.getState().signInNeeded, true);
    const asked = door.seen.length;
    await door.timers.advance(10 * MIN);
    assert.equal(door.seen.length, asked, 'zero requests during the 10 minutes');
    const outcome = await door.controller.scan(REF_A);
    assert.deepEqual(offlineResult(outcome), { kind: 'cannot-decide' });
    door.route.handler = routes({ manifest: () => json({ error: 'no' }, 401), checkin: () => json(admitBody(D24)) });
    const shown = await door.controller.scan(REF_A);
    assert.equal(shown.via, 'online');
    await settle();
    assert.equal(urls(door.seen, MANIFEST_PATH).length - 1, 1, 'exactly one tick follows an online answer');
  });

  it('SV26: 401 on the upload is the same end state and the pull is not attempted in that round', PENDING_DEV, async () => {
    const store = await withQueue();
    const door = doorOn(store, sast(D24, '10:00:00'));
    door.route.handler = routes({ batch: () => json({ error: 'no' }, 401), manifest: () => json(quietDelta(door.timers)) });
    await door.controller.start();
    const state = await v1(store).readState();
    assert.equal(state.signedOut, true);
    assert.equal(state.meta, null);
    assert.equal(urls(door.seen, MANIFEST_PATH).length, 0);
    assert.equal(store.queue.size, 1);
  });

  it('SV27: 401 on a scan: via none sign-in, marker set, list wiped, nothing queued', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json(quietDelta(door.timers)), checkin: () => json({ error: 'no' }, 401) }) });
    await door.controller.start();
    assert.deepEqual(await door.controller.scan(REF_A), { via: 'none', reason: 'sign-in' });
    const state = await v1(store).readState();
    assert.equal(state.signedOut, true);
    assert.equal(state.meta, null);
    assert.equal(store.queue.size, 0);
  });

  it('SV28: sign-out while a pull is in flight: the late answer writes nothing, marker stays', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const gate = deferred<Response>();
    const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => gate.promise }) });
    const tick = door.controller.tick();
    await settle();
    await v1(store).setSignedOut();
    await v1(store).wipeList();
    gate.resolve(json(manifest(sast(D24, '10:00:00'), { full: true, entries: listAB() })));
    await tick;
    const state = await v1(store).readState();
    assert.equal(state.meta, null);
    assert.equal(state.signedOut, true);
  });

  it('SV29: a pull after re-sign-in clears the marker and stores the list together', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    await v1(store).setSignedOut();
    const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json(manifest(door.timers.now, { entries: listAB() })) }) });
    await door.controller.start();
    const state = await v1(store).readState();
    assert.equal(state.signedOut, false);
    assert.notEqual(state.meta, null);
    assert.equal(door.controller.getState().signInNeeded, false);
  });

  it('SV30: sign-out whose wipe fails twice is failed and never deletes the database; the next start keeps the list unusable', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    let wipes = 0;
    let deleted = 0;
    const flaky = intercept(store, { wipeList: () => { wipes += 1; throw new StoreError('failed'); } });
    // The v1 sign-out takes only the store; an extra dep from the pre-v1 shape is harmless and counted.
    const signOut = wipeDoorPhoneOnSignOut as (deps: { store: MemoryDoorStore; deleteDatabase: () => Promise<void> }) => Promise<string>;
    const result = await signOut({ store: flaky, deleteDatabase: async () => { deleted += 1; } });
    assert.equal(result, 'failed');
    assert.equal(deleted, 0, 'no database delete is attempted');
    assert.ok(wipes >= 2);
    const door = doorOn(store, sast(D24, '10:00:00'), { via: flaky });
    await door.controller.start();
    assert.equal(door.controller.getState().listReady, false);
    assert.notEqual(door.controller.getState().storageFailure, null);
    assert.deepEqual(offlineResult(await door.controller.scan(REF_A)), { kind: 'cannot-decide' });
  });

  it('SV31 (accepted RR6): marker and wipes all fail: same uid keeps a usable list, another uid wipes it at start', PENDING_DEV, async () => {
    const same = await seededAt(D24, '09:00:00');
    const failing = intercept(same, { setSignedOut: () => { throw new StoreError('failed'); }, wipeList: () => { throw new StoreError('failed'); } });
    const signOut = wipeDoorPhoneOnSignOut as (deps: { store: MemoryDoorStore; deleteDatabase: () => Promise<void> }) => Promise<string>; // pre-v1 dep shape, v1 ignores deleteDatabase
    assert.equal(await signOut({ store: failing, deleteDatabase: async () => undefined }), 'failed');
    const a = doorOn(same, sast(D24, '10:00:00'));
    await a.controller.start();
    assert.equal(a.controller.getState().listReady, true);
    const other = await seededAt(D24, '09:00:00');
    const failingOther = intercept(other, { setSignedOut: () => { throw new StoreError('failed'); }, wipeList: () => { throw new StoreError('failed'); } });
    await (wipeDoorPhoneOnSignOut as (deps: { store: MemoryDoorStore; deleteDatabase: () => Promise<void> }) => Promise<string>)({ store: failingOther, deleteDatabase: async () => undefined });
    const b = doorOn(other, sast(D24, '10:00:00'), { uid: 'uid-b' });
    await b.controller.start();
    assert.equal(b.controller.getState().listReady, false);
    assert.equal((await v1(other).readState()).meta, null);
  });

  it('SV32: marker set while the list survived: offline cannot-decide; online skips the queue check, POSTs, shows the answer, writes no mark', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    await v1(store).setSignedOut();
    const door = doorOn(store, sast(D24, '10:00:00'));
    await door.controller.start();
    assert.deepEqual(offlineResult(await door.controller.scan(REF_A)), { kind: 'cannot-decide' });
    door.route.handler = routes({ checkin: () => json(admitBody(D24)) });
    const online = await door.controller.scan(REF_A);
    assert.equal(online.via, 'online');
    assert.deepEqual(markIds(store), []);
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV36 Retry-After is never shortened by scans (scheduler)', () => {
  const cases: [string, () => string, number][] = [
    ['seconds', () => '300', 300_000],
    ['an HTTP date', () => new Date(sast(D24, '10:00:00') + 300_000).toUTCString(), 300_000],
    ['an unreadable value waits 60 s', () => 'soon', 60_000],
  ];
  for (const [name, header, waitMs] of cases) {
    it(`Retry-After as ${name}: no manifest or batch request before the wait is over, despite offline scans`, PENDING_DEV, async () => {
      const store = await seededAt(D24, '09:00:00');
      const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json({ e: 1 }, 429, { 'Retry-After': header() }) }) });
      await door.controller.tick();
      const sent = door.seen.length;
      door.route.handler = netDown;
      for (const offset of [10_000, 20_000, 30_000]) {
        door.timers.now = sast(D24, '10:00:00') + offset;
        await door.controller.scan(REF_A);
      }
      await door.timers.advance(waitMs - 1_000);
      const sync = door.seen.slice(sent).filter((s) => s.url.startsWith(MANIFEST_PATH) || s.url === BATCH_PATH);
      assert.deepEqual(sync, [], 'no scheduler request before Retry-After is over');
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe('SV37-SV38 the online answer table (rule b) and the lost answer (eventId)', () => {
  const answers: [string, () => Response, 'offline' | 'online' | 'none-busy'][] = [
    ['503 JSON', () => json({ error: 'x' }, 503), 'offline'],
    ['400 JSON infra-error', () => json({ code: 'infra-error' }, 400), 'offline'],
    ['200 not json', () => new Response('not json', { status: 200 }), 'offline'],
    ['404 HTML', () => new Response('<html></html>', { status: 404, headers: { 'content-type': 'text/html' } }), 'none-busy'],
    ['429', () => json({ error: 'slow' }, 429), 'none-busy'],
    ['409 JSON refusal', () => json({ success: false, code: 'already-checked-in' }, 409), 'online'],
  ];
  for (const [name, answer, expected] of answers) {
    it(`${name}`, PENDING_DEV, async () => {
      const store = await seededAt(D24, '09:00:00');
      const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json(quietDelta(door.timers)), checkin: () => answer() }) });
      await door.controller.start();
      const outcome = await door.controller.scan(REF_A);
      if (expected === 'none-busy') assert.deepEqual(outcome, { via: 'none', reason: 'busy' });
      else assert.equal(outcome.via, expected);
      if (expected !== 'offline') assert.equal(store.queue.size, 0);
      if (expected === 'offline') assert.equal(store.queue.size, 1);
    });
  }

  it('SV38: the server commits then the answer is lost; the offline decision reuses the eventId; an already-applied acknowledgement removes the row', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    let sent = '';
    const door = doorOn(store, sast(D24, '10:00:00'), {
      handler: routes({
        manifest: () => json(quietDelta(door.timers)),
        checkin: (_u, init) => {
          sent = (JSON.parse(String(init.body)) as { eventId: string }).eventId;
          return new Promise<Response>((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
        },
      }),
    });
    await door.controller.start();
    const pending = door.controller.scan(REF_A);
    await settleUntil(() => sent !== '', 'the check-in request was sent');
    await door.timers.advance(5_000);
    const outcome = await pending;
    assert.equal(offlineResult(outcome).kind, 'admitted');
    assert.deepEqual([...store.queue.keys()], [sent], 'the queued row carries the id the online request sent');
    door.route.handler = routes({
      manifest: () => json(quietDelta(door.timers)),
      batch: () => json({ results: [{ eventId: sent, recorded: false, conflict: 'already-applied' }] }),
    });
    await door.controller.tick();
    assert.equal(store.queue.size, 0);
  });
});

// ---------------------------------------------------------------------------------------------
describe('SV39 a store that fails on every call: plain online, never a fast loop (G1)', () => {
  it('every store method rejects: each scan goes online and every answer is shown; storageFailure set; failed rounds back off', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    const names = ['readState', 'recordDecision', 'applyList', 'markAdmitted', 'setOfflineOffDay', 'setSignedOut', 'wipeList', 'queuedScans', 'queueSize', 'removeScans', 'readDeviceId', 'writeDeviceId'];
    const hooks: Record<string, () => void> = {};
    for (const name of names) hooks[name] = () => { throw new StoreError('failed'); };
    const broken = intercept(store, hooks);
    const times: number[] = [];
    const door = doorOn(store, sast(D24, '10:00:00'), { via: broken });
    door.route.handler = routes({
      manifest: () => {
        times.push(door.timers.now);
        return json(manifest(door.timers.now));
      },
      checkin: () => json(admitBody(D24)),
    });
    await door.controller.start();
    assert.notEqual(door.controller.getState().storageFailure, null);
    assert.equal((await door.controller.scan(REF_A)).via, 'online');
    await door.timers.advance(10 * MIN);
    const gaps = times.slice(1).map((t, i) => t - (times[i] ?? 0));
    assert.ok(gaps.every((g) => g >= 20_000), `no loop faster than the 20 s probe: ${gaps.join(',')}`);
    assert.ok(times.length < 30, 'a failed store round counts as a failed round');
  });
});

// ---------------------------------------------------------------------------------------------
describe('RR documentation rows (accepted residual risks, pinned as behaviour, never defects)', () => {
  it('RR3 is SV16 (a clock set back before any admission still admits) and RR1/RR2/RR6/RR9 are SV13/SV20/SV31/SV40: see those rows', () => {
    assert.ok(true);
  });

  it('RR4: with no stored list the queue check is skipped; the server may admit online a ticket still queued offline', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const row = queued(1, { eventId: 'ev-a', k: kA, day: D24 });
    store.queue.set(row.eventId, row);
    await v1(store).wipeList();
    const door = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ checkin: () => json(admitBody(D24)) }) });
    await door.controller.start();
    const outcome = await door.controller.scan(REF_A);
    assert.equal(outcome.via, 'online');
    assert.equal(urls(door.seen, CHECKIN).length, 1);
  });

  it('RR5: two tabs, one admitting online while the other admits offline before the mark is written, can both admit', PENDING_DEV, async () => {
    const store = await seededAt(D24, '09:00:00');
    const gate = deferred<Response>();
    const online = doorOn(store, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json(quietDelta(online.timers)), checkin: () => gate.promise }) });
    await online.controller.start();
    const pending = online.controller.scan(REF_A);
    await settle();
    const other = await scanOffline({ store, rawScan: REF_A, eventId: 'tab-b', phoneNowMs: sast(D24, '10:00:01'), sessionUid: UID });
    gate.resolve(json(admitBody(D24)));
    const first = await pending;
    assert.equal(first.via, 'online');
    assert.equal(other.kind, 'admitted');
  });

  it('RR7: an event the server rejects alone stays queued, is never deleted without an acknowledgement and never blocks the others', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    for (const id of ['e1', 'e2', 'e3']) store.queue.set(id, queued(Number(id.slice(1)), { eventId: id }));
    const { fetchImpl } = fakeFetch((_u, init) => {
      const events = (JSON.parse(String(init.body)) as { events: { eventId: string }[] }).events.map((e) => e.eventId);
      return events.includes('e2') ? json({ code: 'bad' }, 400) : json({ results: events.map((eventId) => ({ eventId, recorded: true, conflict: null })) });
    });
    await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1', new Set());
    assert.deepEqual([...store.queue.keys()], ['e2']);
  });

  it('RR8: poison isolation that meets the account limit stops the round at the 429 and keeps every row', PENDING_DEV, async () => {
    const store = new MemoryDoorStore();
    for (let i = 1; i <= 4; i += 1) store.queue.set(`e${i}`, queued(i, { eventId: `e${i}` }));
    const { fetchImpl, seen } = fakeFetch(() => json({ error: 'slow' }, 429, { 'Retry-After': '60' }));
    await uploadQueue({ store, fetchImpl, now: () => T0 }, 'door-1', new Set());
    assert.equal(seen.length, 1, 'no further request after a 429');
    assert.equal(store.queue.size, 4);
  });

  it('RR10: offline admission is unavailable (cannot-decide) while signed out, after a parameter change, behind lastSeenMs, past 00:00 inside the grant, and for another uid', PENDING_DEV, async () => {
    const at = sast(D24, '10:00:00');
    const signedOut = await seededAt(D24, '09:00:00');
    await v1(signedOut).setSignedOut();
    const offDay = await seededAt(D24, '09:00:00');
    await v1(offDay).setOfflineOffDay(D24);
    const behind = await seededAt(D24, '09:00:00');
    const fresh = await seededAt(D24, '23:00:00', undefined, { grantExpiresAt: '2027-09-25T05:00:00.000Z' });
    const cases: [string, MemoryDoorStore, number, string][] = [
      ['signed out (O2)', signedOut, at, UID],
      ['off for the day (O3)', offDay, at, UID],
      ['clock behind lastSeenMs (O4)', behind, sast(D24, '08:30:00'), UID],
      ['past midnight inside the grant (O5)', fresh, sast(D25, '00:10:00'), UID],
      ['another uid (O2)', await seededAt(D24, '09:00:00'), at, 'uid-other'],
    ];
    for (const [name, store, now, uid] of cases) {
      const result = await scanOffline({ store, rawScan: REF_A, eventId: `rr10-${name}`, phoneNowMs: now, sessionUid: uid });
      assert.deepEqual(result, name.includes('O4') ? { kind: 'cannot-decide', clockWarning: true } : { kind: 'cannot-decide' }, name);
      assert.equal(store.queue.size, 0, `${name}: nothing queued`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('decision-table exits no vector reaches (N0, O6)', () => {
  it('N0: with no usable list, or the off-day flag, or sign-in needed, every scan asks the server first', PENDING_DEV, async () => {
    const empty = new MemoryDoorStore();
    const door = doorOn(empty, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json({ e: 1 }, 503), checkin: () => json(admitBody(D24)) }) });
    await door.controller.start();
    assert.equal((await door.controller.scan(REF_A)).via, 'online');
    const off = await seededAt(D24, '09:00:00');
    await v1(off).setOfflineOffDay(D24);
    const offDoor = doorOn(off, sast(D24, '10:00:00'), { handler: routes({ manifest: () => json(quietDelta(offDoor.timers)), checkin: () => json(admitBody(D24)) }) });
    await offDoor.controller.start();
    assert.equal((await offDoor.controller.scan(REF_A)).via, 'online');
    assert.equal(urls(offDoor.seen, CHECKIN).length, 1);
  });

  it('O6: a derivation that throws (PBKDF2 with 0 iterations) is cannot-decide and writes nothing; a garbage text still derives and is a not-on-device refusal', PENDING_DEV, async () => {
    const garbage = await seededAt(D24, '09:00:00');
    assert.deepEqual(
      await scanOffline({ store: garbage, rawScan: 'not a reference', eventId: 'o6g', phoneNowMs: sast(D24, '10:00:00'), sessionUid: UID }),
      { kind: 'refused', code: 'not-on-device' },
    );
    const store = await seededAt(D24, '09:00:00', listAB(), { iterations: 0 });
    const result = await scanOffline({ store, rawScan: REF_A, eventId: 'o6', phoneNowMs: sast(D24, '10:00:00'), sessionUid: UID });
    assert.deepEqual(result, { kind: 'cannot-decide' });
    assert.equal(store.queue.size, 0);
    assert.deepEqual(markIds(store), []);
  });

  it('every controller started in this file is stopped', () => {
    stopAllDoorControllers();
  });
});
