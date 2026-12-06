import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DoorController, type ControllerDeps } from '@/lib/door-offline/controller';
import { deriveDoorKeys, doorScanProof } from '@/lib/door-offline/door-key';
import { MemoryDoorStore } from '@/lib/door-offline/memory-store.test-helper';
import { markOnlineAdmission, queuedHere, scanOffline } from '@/lib/door-offline/offline-scan';
import { wipeDoorPhoneOnSignOut } from '@/lib/door-offline/sign-out';
import { planDecision } from '@/lib/door-offline/scan-plan';
import { listVersion, type PreparedScan, type QueuedScan, type StoredListMeta } from '@/lib/door-offline/store';
import {
  BATCH_PATH,
  MANIFEST_PATH,
  pullList,
  uploadQueue,
} from '@/lib/door-offline/sync';

const BOOKING_REF = 'SAOC-2027-ABCDEFGHJKMN';
const SALT = 'cc'.repeat(16);
const ITERATIONS = 1;
const UID = 'staff-1';
const NOW_MS = new Date('2027-09-24T10:00:00+02:00').getTime();
const DAY = '2027-09-24';
const GRANT = '2027-09-24T22:00:00.000Z';
const STAMP = 'v1.1.' + 'd'.repeat(64);
const EVENT_A = '11111111-1111-4111-8111-111111111111';
const EVENT_B = '22222222-2222-4222-8222-222222222222';
const EVENT_C = '33333333-3333-4333-8333-333333333333';
const FIVE_MINUTES_MS = 5 * 60_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function metaFor(overrides: Partial<StoredListMeta> = {}): StoredListMeta {
  return {
    showId: 'show1',
    salt: SALT,
    iterations: ITERATIONS,
    window: { startDate: '2027-09-23T00:00:00+02:00', endDate: '2027-09-26T23:59:59+02:00' },
    daySelectionTypes: [],
    excludedDaysByType: {},
    testing: null,
    liveMode: true,
    grantExpiresAt: GRANT,
    uid: UID,
    cursor: 'c1',
    listStamp: STAMP,
    complete: true,
    pending: 0,
    listDay: DAY,
    lastSyncServerAt: '2027-09-24T08:00:00.000Z',
    clockOffsetMs: 0,
    lastSeenMs: NOW_MS,
    ...overrides,
  };
}

async function loadedStore(overrides: Partial<StoredListMeta> = {}): Promise<MemoryDoorStore> {
  const store = new MemoryDoorStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  await store.applyList({
    meta: metaFor(overrides),
    entries: [{ k, t: 'day-visitor', s: 'paid', d: null, c: [], x: false }],
    full: true,
    signedOutAtStart: false,
  });
  return store;
}

function scan(
  store: MemoryDoorStore,
  eventId: string,
  rawScan = BOOKING_REF,
  extra: { uid?: string; phoneNowMs?: number } = {}
) {
  return scanOffline({
    store,
    rawScan,
    eventId,
    phoneNowMs: extra.phoneNowMs ?? NOW_MS,
    sessionUid: extra.uid ?? UID,
  });
}

function queuedRow(eventId: string, k: string, overrides: Partial<QueuedScan> = {}): QueuedScan {
  return {
    eventId,
    k,
    outcome: 'admit',
    day: DAY,
    deviceScannedAt: new Date(NOW_MS).toISOString(),
    clockOffsetMs: 0,
    scannedByUid: UID,
    listStamp: STAMP,
    scanProof: 'p'.repeat(8),
    ...overrides,
  };
}

test('O10: an admitted ticket is refused on a second scan, with queue rows, a mark and lastSeenMs', async () => {
  const store = await loadedStore({ lastSeenMs: NOW_MS - 1000 });
  assert.equal((await scan(store, EVENT_A)).kind, 'admitted');
  assert.deepEqual(await scan(store, EVENT_B), { kind: 'refused', code: 'already-checked-in' });
  assert.equal(await store.queueSize(), 2);
  assert.equal(store.marks.size, 1);
  assert.equal((await store.readState()).meta?.lastSeenMs, NOW_MS);
  for (const entry of store.entries.values()) assert.deepEqual(entry.c, [], 'a scan never writes a list entry');
  const rows = await store.queuedScans(10);
  assert.deepEqual(rows.map((row) => [row.outcome, row.day]), [['admit', DAY], ['already-checked-in', null]]);
});

test('privacy: nothing identifying a person is ever written', async () => {
  const store = await loadedStore();
  await scan(store, EVENT_A);
  await scan(store, EVENT_B);
  await scan(store, EVENT_C, 'SAOC-2027-ZZZZZZZZZZZZ');
  const written = store.dump().toLowerCase();
  for (const forbidden of [BOOKING_REF, 'abcdefghjkmn', 'zzzzzzzzzzzz', '@', 'name', 'phone', 'email']) {
    assert.equal(written.includes(forbidden.toLowerCase()), false, `stored data contains ${forbidden}`);
  }
});

test('O11: a failed transaction is a visible failure and nothing was admitted', async () => {
  const store = await loadedStore();
  store.failWrites = 'quota';
  assert.deepEqual(await scan(store, EVENT_A), { kind: 'storage-failed', failure: 'quota' });
  assert.equal(await store.queueSize(), 0);
  assert.equal(store.marks.size, 0);
  store.failWrites = null;
  assert.equal((await scan(store, EVENT_B)).kind, 'admitted');
});

test('O8: an unknown ticket is refused only when the list is complete; nothing is written otherwise', async () => {
  const complete = await loadedStore();
  assert.deepEqual(await scan(complete, EVENT_A, 'SAOC-2027-ZZZZZZZZZZZZ'), { kind: 'refused', code: 'not-on-device' });
  const partial = await loadedStore({ complete: false });
  assert.deepEqual(await scan(partial, EVENT_A, 'SAOC-2027-ZZZZZZZZZZZZ'), { kind: 'cannot-decide' });
  assert.equal(await partial.queueSize(), 0);
});

test('R5 O5: before the list day nothing is decided; at the grant the answer is offline-expired', async () => {
  const store = await loadedStore({ lastSeenMs: NOW_MS - MS_PER_DAY });
  const dayBefore = NOW_MS - MS_PER_DAY;
  assert.deepEqual(await scan(store, EVENT_A, BOOKING_REF, { phoneNowMs: dayBefore }), { kind: 'cannot-decide' });
  assert.equal(await store.queueSize(), 0);
  const afterGrant = Date.parse(GRANT) + 1;
  const store2 = await loadedStore({ lastSeenMs: afterGrant });
  assert.deepEqual(await scan(store2, EVENT_B, BOOKING_REF, { phoneNowMs: afterGrant }), {
    kind: 'refused',
    code: 'offline-expired',
  });
  assert.equal(await store2.queueSize(), 1);
});

test('O2: a missing list or another account cannot decide offline', async () => {
  assert.deepEqual(await scan(new MemoryDoorStore(), EVENT_A), { kind: 'cannot-decide' });
  const store = await loadedStore();
  assert.deepEqual(await scan(store, EVENT_A, BOOKING_REF, { uid: 'someone-else' }), { kind: 'cannot-decide' });
});

test('O3: offlineOffDay of the list day stops offline decisions (the session flag is the controller\'s)', async () => {
  const store = await loadedStore();
  await store.setOfflineOffDay(DAY);
  assert.deepEqual(await scan(store, EVENT_A), { kind: 'cannot-decide' });
  const earlier = await loadedStore();
  await earlier.setOfflineOffDay('2027-09-23');
  assert.equal((await scan(earlier, EVENT_A)).kind, 'admitted', 'an earlier day does not turn today off');
  assert.equal(await store.queueSize(), 0);
});

test('R2 O4: a clock more than 5 minutes behind lastSeenMs cannot decide and warns; within 5 minutes it can', async () => {
  const behind = await loadedStore({ lastSeenMs: NOW_MS + FIVE_MINUTES_MS + 1000 });
  assert.deepEqual(await scan(behind, EVENT_A), { kind: 'cannot-decide', clockWarning: true });
  assert.equal(await behind.queueSize(), 0);
  const within = await loadedStore({ lastSeenMs: NOW_MS + FIVE_MINUTES_MS - 1000 });
  assert.equal((await scan(within, EVENT_A)).kind, 'admitted');
  assert.equal((await within.readState()).meta?.lastSeenMs, NOW_MS + FIVE_MINUTES_MS - 1000, 'an admission only raises it');
});

test('O7: a list that changed between the checks and the transaction is not decided on', async () => {
  const store = await loadedStore();
  const { meta } = await store.readState();
  assert.notEqual(meta, null);
  if (meta === null) return;
  const { k, scanKey } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  const scanProof = await doorScanProof(scanKey, EVENT_A, k);
  const prepared = (version: string): PreparedScan => ({ eventId: EVENT_A, k, scanProof, phoneNowMs: NOW_MS, sessionUid: UID, version });
  const record = (version: string) => store.recordDecision(prepared(version), (snapshot) => planDecision(snapshot, prepared(version)));
  assert.deepEqual(await record(listVersion({ ...meta, cursor: 'older' })), { kind: 'cannot-decide' });
  assert.equal(await store.queueSize(), 0);
  store.signedOut = true;
  assert.deepEqual(await record(listVersion(meta)), { kind: 'cannot-decide' });
  assert.equal(await store.queueSize(), 0);
  store.signedOut = false;
  assert.equal((await record(listVersion(meta))).kind, 'admitted');
});

test('R1: only a same-day FULL apply with different key parameters writes offlineOffDay', async () => {
  const store = await loadedStore();
  const apply = (meta: StoredListMeta, full: boolean, store: MemoryDoorStore) =>
    store.applyList({ meta, entries: [], full, signedOutAtStart: false });
  await apply(metaFor({ cursor: 'c2' }), false, store);
  assert.equal(store.offlineOffDay, null);
  await apply(metaFor({ salt: 'dd'.repeat(16) }), true, store);
  assert.equal(store.offlineOffDay, DAY);
  assert.deepEqual(store.lastParams, { params: `${ITERATIONS}:${'dd'.repeat(16)}`, day: DAY });
  const nextDay = await loadedStore();
  await apply(metaFor({ salt: 'ee'.repeat(16), listDay: '2027-09-25' }), true, nextDay);
  assert.equal(nextDay.offlineOffDay, null, 'a new day starts clean');
});

test('R3: an online mark counts offline; a wipe keeps marks; a full apply drops marks older than 7 days', async () => {
  const store = await loadedStore();
  assert.equal(await markOnlineAdmission(store, BOOKING_REF, DAY, UID), 'marked');
  assert.deepEqual(await scan(store, EVENT_A), { kind: 'refused', code: 'already-checked-in' });
  assert.equal(await markOnlineAdmission(store, BOOKING_REF, 'not-a-day', UID), 'skipped');
  assert.equal(await markOnlineAdmission(new MemoryDoorStore(), BOOKING_REF, DAY, UID), 'skipped');
  await store.wipeList();
  assert.equal(store.marks.size, 1);
  await store.markAdmitted('old', '2027-09-10');
  await store.markAdmitted('edge', '2027-09-17');
  await store.applyList({ meta: metaFor(), entries: [], full: false, signedOutAtStart: false });
  assert.equal(store.marks.size, 3, 'a delta removes nothing');
  await store.applyList({ meta: metaFor(), entries: [], full: true, signedOutAtStart: false });
  assert.deepEqual([...store.marks.values()].map((mark) => mark.k).sort(), ['edge', (await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS)).k].sort());
  store.failWrites = 'failed';
  assert.equal(await markOnlineAdmission(store, BOOKING_REF, DAY, UID), 'failed', 'a failed write is reported so the caller falls back');
});

test('R4: queuedHere is true only for an admit row of the list day, today, with a sound clock', async () => {
  const store = await loadedStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  assert.equal(await queuedHere(store, BOOKING_REF, NOW_MS, UID), false);
  store.enqueue(queuedRow(EVENT_A, k, { outcome: 'already-checked-in', day: null }));
  assert.equal(await queuedHere(store, BOOKING_REF, NOW_MS, UID), false, 'a refusal row is not an admission');
  store.enqueue(queuedRow(EVENT_B, k));
  assert.equal(await queuedHere(store, BOOKING_REF, NOW_MS, UID), true);
  assert.equal(await queuedHere(store, BOOKING_REF, NOW_MS - MS_PER_DAY, UID), false, 'not today');
  assert.equal(await queuedHere(store, BOOKING_REF, NOW_MS - 2 * 60_000, UID), true, 'within the clock tolerance');
  assert.equal(await queuedHere(store, BOOKING_REF, NOW_MS - 2 * FIVE_MINUTES_MS, UID), false, 'clock behind');
  const behind = await loadedStore({ lastSeenMs: NOW_MS + 2 * FIVE_MINUTES_MS });
  behind.enqueue(queuedRow(EVENT_B, k));
  assert.equal(await queuedHere(behind, BOOKING_REF, NOW_MS, UID), false, 'clock behind');
  assert.equal(await queuedHere(store, BOOKING_REF, NOW_MS, 'someone-else'), false);
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function manifestBody(full: boolean, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'door-manifest/v1',
    full,
    showId: 'show1',
    serverNow: new Date(NOW_MS).toISOString(),
    cursor: 'c2',
    salt: SALT,
    iterations: ITERATIONS,
    window: null,
    daySelectionTypes: [],
    excludedDaysByType: {},
    testing: null,
    liveMode: true,
    grantExpiresAt: '2027-09-25T00:00:00.000Z',
    uid: UID,
    complete: true,
    pending: 0,
    listStamp: STAMP,
    entries: [],
    ...overrides,
  };
}

function depsWith(store: MemoryDoorStore, fetchImpl: typeof fetch) {
  return { store, fetchImpl, now: () => NOW_MS };
}

test('R5: a full apply stamps the day and caps the grant at the end of that SAST day; lastSeenMs = serverNow', async () => {
  const store = new MemoryDoorStore();
  const result = await pullList(depsWith(store, async () => jsonResponse(manifestBody(true))), UID);
  assert.equal(result.kind, 'ok');
  const meta = (await store.readState()).meta;
  assert.equal(meta?.listDay, DAY);
  assert.equal(meta?.grantExpiresAt, '2027-09-24T20:00:00.000Z', 'serverNow plus the grant cap, before the day end');
  assert.equal(meta?.lastSeenMs, NOW_MS);
});

test('R5 R1: a delta of another day, or with other key parameters, is discarded and one full pull follows', async () => {
  for (const drift of [{ serverNow: new Date(NOW_MS + MS_PER_DAY).toISOString() }, { salt: 'dd'.repeat(16) }]) {
    const store = await loadedStore();
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));
      return jsonResponse(urls.length === 1 ? manifestBody(false, drift) : manifestBody(true, drift));
    };
    const result = await pullList(depsWith(store, fetchImpl), UID);
    assert.equal(result.kind, 'ok');
    assert.deepEqual(urls, [`${MANIFEST_PATH}?since=c1`, MANIFEST_PATH]);
    assert.equal(result.kind === 'ok' && result.full, true);
  }
});

test('R5: no delta is asked for when the list is not of today', async () => {
  const store = await loadedStore({ listDay: '2027-09-23' });
  const urls: string[] = [];
  await pullList(depsWith(store, async (url) => {
    urls.push(String(url));
    return jsonResponse(manifestBody(true));
  }), UID);
  assert.deepEqual(urls, [MANIFEST_PATH]);
});

test('R2: an unusable clock offset is reported and nothing is applied', async () => {
  const store = await loadedStore();
  const far = jsonResponse(manifestBody(true, { serverNow: new Date(NOW_MS + 3 * MS_PER_DAY).toISOString() }));
  assert.deepEqual(await pullList(depsWith(store, async () => far), UID), { kind: 'clock-unusable' });
});

test('R7: 401 and 403 on the manifest are reported; the list is wiped by the controller path, not the sync', async () => {
  for (const status of [401, 403] as const) {
    const store = await loadedStore();
    assert.deepEqual(await pullList(depsWith(store, async () => jsonResponse({}, status)), UID), {
      kind: 'unauthorized',
      status,
    });
  }
});

test('R7: while the marker is set a pull that did not begin with it writes nothing; one that did clears it', async () => {
  const store = await loadedStore();
  await store.setSignedOut();
  assert.equal((await store.readState()).meta, null, 'the list reads as absent');
  assert.equal(await store.applyList({ meta: metaFor({ cursor: 'late' }), entries: [], full: false, signedOutAtStart: false }), 'signed-out');
  assert.equal(store.signedOut, true);
  assert.equal(store.meta?.cursor, 'c1');
  const pulled = await pullList(depsWith(store, async () => jsonResponse(manifestBody(true))), UID);
  assert.equal(pulled.kind, 'ok');
  assert.equal(store.signedOut, false);
  assert.equal((await store.readState()).meta?.cursor, 'c2');
});

test('R7: sign-out wipes the list only, with one retry, and reports wiped or failed', async () => {
  const store = await loadedStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  store.enqueue(queuedRow(EVENT_A, k));
  await store.markAdmitted(k, DAY);
  assert.equal(await wipeDoorPhoneOnSignOut({ store }), 'wiped');
  assert.equal(store.meta, null);
  assert.equal(store.signedOut, true);
  assert.equal(store.queue.size, 1);
  assert.equal(store.marks.size, 1);
  assert.notEqual(store.lastParams, null);
  const failing = await loadedStore();
  failing.failWrites = 'failed';
  assert.equal(await wipeDoorPhoneOnSignOut({ store: failing }), 'failed');
  assert.equal(failing.signedOut, true, 'the marker is still set');
});

function poisonRoute(poison: string, sent: string[][]): typeof fetch {
  return async (_url, init) => {
    const { events } = JSON.parse(String(init?.body)) as { events: { eventId: string }[] };
    const ids = events.map((event) => event.eventId);
    sent.push(ids);
    if (ids.includes(poison)) return jsonResponse({}, 400);
    return jsonResponse({ results: ids.map((eventId) => ({ eventId, recorded: true, conflict: null })) });
  };
}

async function queueOf(count: number): Promise<MemoryDoorStore> {
  const store = await loadedStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  for (let index = 1; index <= count; index += 1) {
    store.enqueue(queuedRow(`e${index}`, k, { deviceScannedAt: new Date(NOW_MS + index).toISOString() }));
  }
  return store;
}

test('R6: one poison event among five: exactly eight requests, it alone stays, the next round skips it', async () => {
  const store = await queueOf(5);
  const sent: string[][] = [];
  const rejected = new Set<string>();
  const first = await uploadQueue(depsWith(store, poisonRoute('e3', sent)), 'door-1', rejected);
  assert.deepEqual(sent, [['e1', 'e2', 'e3', 'e4', 'e5'], ['e1'], ['e2', 'e3'], ['e2'], ['e3', 'e4'], ['e3'], ['e4'], ['e5']]);
  assert.equal(first.kind, 'capped');
  assert.deepEqual([...store.queue.keys()], ['e3']);
  assert.deepEqual([...rejected], ['e3']);
  const next: string[][] = [];
  assert.deepEqual(await uploadQueue(depsWith(store, poisonRoute('e3', next)), 'door-1', rejected), { kind: 'done', sent: 0 });
  assert.deepEqual(next, [], 'a session-rejected event is not re-sent');
});

test('R6: 200 events with e1 poison: the round is 200,1,1,2,4,8,16,32 and removes 63; the next starts normal', async () => {
  const store = await queueOf(200);
  const sent: string[][] = [];
  const rejected = new Set<string>();
  await uploadQueue(depsWith(store, poisonRoute('e1', sent)), 'door-1', rejected);
  assert.deepEqual(sent.map((batch) => batch.length), [200, 1, 1, 2, 4, 8, 16, 32]);
  assert.equal(store.queue.size, 137);
  const second: string[][] = [];
  await uploadQueue(depsWith(store, poisonRoute('e1', second)), 'door-1', rejected);
  assert.equal(second.length, 1);
  assert.equal(second[0]?.length, 136, 'normal mode again, e1 skipped');
});

test('R6: after a reload (empty set) the poison event is tried again and rejected again; it stays queued', async () => {
  const store = await queueOf(1);
  const sent: string[][] = [];
  const result = await uploadQueue(depsWith(store, poisonRoute('e1', sent)), 'door-1');
  assert.deepEqual(sent, [['e1'], ['e1']]);
  assert.equal(result.kind, 'capped');
  assert.equal(store.queue.size, 1);
});

test('R6: Retry-After is honoured and a 401 or 403 is reported', async () => {
  const store = await loadedStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  store.enqueue(queuedRow(EVENT_A, k));
  assert.deepEqual(
    await uploadQueue(depsWith(store, async () => jsonResponse({}, 429, { 'Retry-After': '90' })), 'door-1'),
    { kind: 'rate-limited', sent: 0, retryAfterMs: 90_000 }
  );
  assert.deepEqual(await uploadQueue(depsWith(store, async () => jsonResponse({}, 401)), 'door-1'), { kind: 'sign-in-needed', sent: 0 });
  assert.deepEqual(await uploadQueue(depsWith(store, async () => jsonResponse({}, 403)), 'door-1'), { kind: 'forbidden', sent: 0 });
  assert.equal(BATCH_PATH.length > 0, true);
});

function controllerFor(store: MemoryDoorStore, fetchImpl: typeof fetch): DoorController {
  let nextId = 0;
  const deps: ControllerDeps = {
    store,
    fetchImpl,
    now: () => NOW_MS,
    sessionUid: UID,
    newId: () => `id-${(nextId += 1)}`,
    setTimer: () => 0,
    clearTimer: () => undefined,
    requestPersistence: async () => true,
  };
  return new DoorController(deps);
}

test('N3c: a network error goes to the offline decision with the same eventId', async () => {
  const store = await loadedStore();
  const bodies: string[] = [];
  const controller = controllerFor(store, async (_url, init) => {
    bodies.push(String(init?.body));
    throw new TypeError('network');
  });
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via, 'offline');
  assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
  const [row] = await store.queuedScans(1);
  assert.equal((JSON.parse(bodies[0]) as { eventId: string }).eventId, row.eventId);
  assert.equal(controller.getState().mode, 'offline');
  assert.equal(controller.getState().listReady, true);
});

test('N1: a ticket this phone queued as admitted today is refused without asking the server', async () => {
  const store = await loadedStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  store.enqueue(queuedRow(EVENT_A, k));
  let asked = 0;
  const controller = controllerFor(store, async () => {
    asked += 1;
    return jsonResponse({});
  });
  assert.deepEqual(await controller.scan(BOOKING_REF), {
    via: 'offline',
    result: { kind: 'refused', code: 'already-checked-in' },
  });
  assert.equal(asked, 0);
});

test('N3a N3b N3d: 401 enters signed-out; 429 and a bare 4xx are busy; nothing is queued', async () => {
  const store = await loadedStore();
  const answers: [Response, 'sign-in' | 'busy'][] = [
    [jsonResponse({}, 401), 'sign-in'],
    [jsonResponse({}, 429), 'busy'],
    [new Response('nope', { status: 422 }), 'busy'],
  ];
  for (const [response, reason] of answers) {
    const outcome = await controllerFor(store, async () => response.clone()).scan(BOOKING_REF);
    assert.deepEqual(outcome, { via: 'none', reason });
  }
  assert.equal(await store.queueSize(), 0);
  assert.equal(store.signedOut, true, 'the 401 set the marker');
  assert.equal(store.meta, null, 'and wiped the list');
});

test('N3e: a decided online admission leaves the mark; a failed mark turns offline decisions off for the day', async () => {
  const store = await loadedStore();
  const admitted = jsonResponse({ success: true, ticket: { day: DAY } });
  const controller = controllerFor(store, async () => admitted.clone());
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via, 'online');
  assert.equal(store.marks.size, 1);
  assert.equal(store.offlineOffDay, null);

  const failing = await loadedStore();
  const second = controllerFor(failing, async () => {
    failing.failWrites = 'failed';
    return admitted.clone();
  });
  assert.equal((await second.scan(BOOKING_REF)).via, 'online');
  assert.equal(failing.marks.size, 0);
  assert.equal(failing.offlineOffDay, null, 'the write failed too, so the session flag carries it');
  assert.equal(second.getState().offlineOff, true);
  assert.equal(second.getState().storageFailure, 'failed');
});

test('F3: an offline admit of a door-test entry keeps its test flag; a real admit has none', async () => {
  const testRef = 'TEST-2027-ABCDEFGHJKMN';
  const store = new MemoryDoorStore();
  const real = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  const test = await deriveDoorKeys(testRef, SALT, ITERATIONS);
  await store.applyList({
    meta: metaFor({ liveMode: false, testing: { on: true, startedAt: '2027-09-24T06:00:00.000Z', endsAt: '2027-09-24T14:00:00.000Z' } }),
    entries: [
      { k: real.k, t: 'day-visitor', s: 'paid', d: null, c: [], x: false },
      { k: test.k, t: 'day-visitor', s: 'paid', d: null, c: [], x: false, z: true },
    ],
    full: true,
    signedOutAtStart: false,
  });
  const testResult = await scan(store, EVENT_A, testRef);
  assert.equal(testResult.kind, 'admitted');
  assert.equal((testResult as { test?: true }).test, true);
  const realResult = await scan(store, EVENT_B);
  assert.equal(realResult.kind, 'admitted');
  assert.equal('test' in realResult, false);
});
