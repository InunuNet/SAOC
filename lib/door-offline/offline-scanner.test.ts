import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DoorController, type ControllerDeps } from '@/lib/door-offline/controller';
import { deriveDoorKeys } from '@/lib/door-offline/door-key';
import { MemoryDoorStore } from '@/lib/door-offline/memory-store.test-helper';
import { scanOffline } from '@/lib/door-offline/offline-scan';
import { StoreError, type StoredListMeta } from '@/lib/door-offline/store';
import { MANIFEST_PATH, pullList, uploadQueue } from '@/lib/door-offline/sync';

const BOOKING_REF = 'SAOC-2027-ABCDEFGHJKMN';
const SALT = 'cc'.repeat(16);
const ITERATIONS = 1;
const UID = 'staff-1';
const NOW_MS = new Date('2027-09-24T10:00:00+02:00').getTime();
const GRANT = '2027-09-25T00:00:00.000Z';
const STAMP = 'v1.1.' + 'd'.repeat(64);
const EVENT_A = '11111111-1111-4111-8111-111111111111';
const EVENT_B = '22222222-2222-4222-8222-222222222222';
const EVENT_C = '33333333-3333-4333-8333-333333333333';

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
    listDay: '2027-09-24',
    lastSyncServerAt: '2027-09-24T08:00:00.000Z',
    clockOffsetMs: 0,
    ...overrides,
  };
}

async function loadedStore(overrides: Partial<StoredListMeta> = {}): Promise<MemoryDoorStore> {
  const store = new MemoryDoorStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  await store.applyList(
    metaFor(overrides),
    [{ k, t: 'day-visitor', s: 'paid', d: null, c: [], x: false }],
    true
  );
  return store;
}

function scan(store: MemoryDoorStore, eventId: string, rawScan = BOOKING_REF, uid = UID) {
  return scanOffline({ store, rawScan, eventId, phoneNowMs: NOW_MS, sessionUid: uid });
}

test('an admitted ticket is refused on a second scan on the same phone', async () => {
  const store = await loadedStore();
  const first = await scan(store, EVENT_A);
  assert.equal(first.kind, 'admitted');
  const second = await scan(store, EVENT_B);
  assert.deepEqual(second, { kind: 'refused', code: 'already-checked-in' });
  assert.equal(await store.queueSize(), 2);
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

test('a failed queue write is a visible failure and nothing was admitted', async () => {
  const store = await loadedStore();
  store.failWrites = 'quota';
  assert.deepEqual(await scan(store, EVENT_A), { kind: 'storage-failed', failure: 'quota' });
  assert.equal(await store.queueSize(), 0);
  store.failWrites = null;
  assert.equal((await scan(store, EVENT_B)).kind, 'admitted');
});

test('an unknown ticket is refused only when the list is complete', async () => {
  const complete = await loadedStore();
  assert.deepEqual(await scan(complete, EVENT_A, 'SAOC-2027-ZZZZZZZZZZZZ'), {
    kind: 'refused',
    code: 'not-on-device',
  });
  const partial = await loadedStore({ complete: false });
  assert.deepEqual(await scan(partial, EVENT_A, 'SAOC-2027-ZZZZZZZZZZZZ'), { kind: 'cannot-decide' });
  assert.equal(await partial.queueSize(), 0);
});

test('an expired grant refuses offline and keeps the list and the queue', async () => {
  const store = await loadedStore();
  assert.equal((await scan(store, EVENT_A)).kind, 'admitted');
  await store.writeMeta(metaFor({ grantExpiresAt: '2027-09-24T07:00:00.000Z' }));
  assert.deepEqual(await scan(store, EVENT_B), { kind: 'refused', code: 'offline-expired' });
  assert.notEqual(await store.readMeta(), null);
  assert.equal(await store.queueSize(), 2);
});

test('a missing list or another account cannot decide offline', async () => {
  assert.deepEqual(await scan(new MemoryDoorStore(), EVENT_A), { kind: 'cannot-decide' });
  const store = await loadedStore();
  assert.deepEqual(await scan(store, EVENT_A, BOOKING_REF, 'someone-else'), { kind: 'cannot-decide' });
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function manifestBody(full: boolean, entries: unknown[] = []): Record<string, unknown> {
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
    grantExpiresAt: GRANT,
    uid: UID,
    complete: true,
    pending: 0,
    listStamp: STAMP,
    entries,
  };
}

function depsWith(store: MemoryDoorStore, fetchImpl: typeof fetch) {
  return { store, fetchImpl, now: () => NOW_MS };
}

test('sign-out of the session (401 or 403 on the manifest) wipes the list but never the queue', async () => {
  for (const status of [401, 403] as const) {
    const store = await loadedStore();
    await scan(store, EVENT_A);
    const result = await pullList(depsWith(store, async () => jsonResponse({}, status)), UID);
    assert.deepEqual(result, { kind: 'unauthorized', status });
    assert.equal(await store.readMeta(), null);
    assert.equal(await store.queueSize(), 1);
  }
});

test('a delta is requested when a list exists, a full list otherwise, and 429 honours Retry-After', async () => {
  const urls: string[] = [];
  const answer = (full: boolean): typeof fetch => async (url) => {
    urls.push(String(url));
    return jsonResponse(manifestBody(full));
  };
  const fresh = new MemoryDoorStore();
  assert.equal((await pullList(depsWith(fresh, answer(true)), UID)).kind, 'ok');
  assert.equal((await pullList(depsWith(fresh, answer(false)), UID)).kind, 'ok');
  assert.equal(urls[0], MANIFEST_PATH);
  assert.equal(urls[1], `${MANIFEST_PATH}?since=c2`);
  const limited = await pullList(depsWith(fresh, async () => jsonResponse({}, 429, { 'Retry-After': '90' })), UID);
  assert.deepEqual(limited, { kind: 'rate-limited', retryAfterMs: 90_000 });
});

test('a captive-portal page or a 5xx is offline and changes nothing', async () => {
  const store = await loadedStore();
  const before = store.dump();
  const html: typeof fetch = async () => new Response('<html>login</html>', { status: 200 });
  assert.deepEqual(await pullList(depsWith(store, html), UID), { kind: 'offline' });
  assert.deepEqual(await pullList(depsWith(store, async () => jsonResponse({}, 503)), UID), { kind: 'offline' });
  assert.equal(store.dump(), before);
});

test('a full list replaces the entries, yet keeps admissions still waiting in the queue', async () => {
  const store = await loadedStore();
  await scan(store, EVENT_A);
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  const stale = { k, t: 'day-visitor', s: 'paid', d: null, c: [], x: false };
  await pullList(depsWith(store, async () => jsonResponse(manifestBody(true, [stale]))), UID);
  const entry = await store.getEntry(k);
  assert.deepEqual(entry?.c, ['2027-09-24']);
  assert.equal((await scan(store, EVENT_B)).kind, 'refused');
});

test('the queue leaves the phone only for event ids the server acknowledged', async () => {
  const store = await loadedStore();
  await scan(store, EVENT_A);
  await scan(store, EVENT_B);
  const down = await uploadQueue(depsWith(store, async () => jsonResponse({ success: false }, 500)), 'door-1');
  assert.equal(down.kind, 'offline');
  assert.equal(await store.queueSize(), 2);
  const partial = await uploadQueue(
    depsWith(store, async () => jsonResponse({ success: false, results: [{ eventId: EVENT_A, recorded: true, conflict: null }] }, 500)),
    'door-1'
  );
  assert.equal(partial.kind, 'offline');
  assert.deepEqual((await store.queuedScans(10)).map((s) => s.eventId), [EVENT_B]);
  const signedOut = await uploadQueue(depsWith(store, async () => jsonResponse({}, 401)), 'door-1');
  assert.equal(signedOut.kind, 'sign-in-needed');
  assert.equal(await store.queueSize(), 1);
  const ok = await uploadQueue(
    depsWith(store, async () => jsonResponse({ success: true, results: [{ eventId: EVENT_B, recorded: true, conflict: null }] })),
    'door-1'
  );
  assert.deepEqual(ok, { kind: 'done', sent: 1 });
  assert.equal(await store.queueSize(), 0);
});

test('a parameter change, a new show or a list wipe never discards unsent admissions', async () => {
  const store = await loadedStore();
  await scan(store, EVENT_A);
  const changed = { ...manifestBody(true), salt: 'ee'.repeat(16), showId: 'show2' };
  await pullList(depsWith(store, async () => jsonResponse(changed)), UID);
  await store.wipeList();
  assert.equal(await store.queueSize(), 1);
});

function controllerFor(store: MemoryDoorStore, fetchImpl: typeof fetch): DoorController {
  let counter = 0;
  const deps: ControllerDeps = {
    ...depsWith(store, fetchImpl),
    sessionUid: UID,
    newId: () => `4444444${counter++}-4444-4444-8444-444444444444`,
    monotonic: () => 0,
    setTimer: () => 0,
    clearTimer: () => undefined,
    requestPersistence: async () => true,
  };
  return new DoorController(deps);
}

test('online first; when the server does not answer the phone decides and queues', async () => {
  const store = await loadedStore();
  const controller = controllerFor(store, async () => {
    throw new TypeError('network down');
  });
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via, 'offline');
  assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
  assert.equal(controller.getState().mode, 'offline');
  assert.equal(controller.getState().queued, 1);
});

test('an online answer is shown as is and nothing is queued', async () => {
  const store = await loadedStore();
  const controller = controllerFor(store, async () => jsonResponse({ success: false, error: 'Ticket not found' }, 404));
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via, 'online');
  assert.equal(await store.queueSize(), 0);
});

test('a clock moved by hand warns, and the scan still decides from the stored list (ruling d)', async () => {
  const store = await loadedStore();
  let mono = 0;
  let wall = NOW_MS;
  const deps: ControllerDeps = {
    store,
    fetchImpl: async () => {
      throw new TypeError('down');
    },
    now: () => wall,
    sessionUid: UID,
    newId: () => EVENT_A,
    monotonic: () => mono,
    setTimer: () => 0,
    clearTimer: () => undefined,
    requestPersistence: async () => true,
  };
  const controller = new DoorController(deps);
  await controller.start();
  wall += 3_600_000; // the wall clock jumps an hour while the monotonic clock moves one second
  mono += 1_000;
  await controller.tick();
  assert.equal(controller.getState().clockWarning, true);
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via, 'offline');
  assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
  assert.equal(await store.queueSize(), 1);
});

/** Runs `fn` when the signal aborts, or at once if it already has (the timer may fire first). */
function onAbort(signal: AbortSignal | null | undefined, fn: () => void): void {
  if (signal?.aborted) fn();
  else signal?.addEventListener('abort', fn);
}

const SCAN_EVENT_ID = '55555555-5555-4555-8555-555555555555';

/** A controller whose 5 s online timer fires at once, so an unanswered request times out. */
function timeoutController(store: MemoryDoorStore, fetchImpl: typeof fetch): DoorController {
  const deps: ControllerDeps = {
    ...depsWith(store, fetchImpl),
    sessionUid: UID,
    newId: () => SCAN_EVENT_ID,
    monotonic: () => 0,
    setTimer: (fn, ms) => {
      if (ms === 5_000) fn();
      return 0;
    },
    clearTimer: () => undefined,
    requestPersistence: async () => true,
  };
  return new DoorController(deps);
}

test('an unanswered online request and the offline admission carry the same event id', async () => {
  const store = await loadedStore();
  const sent: Array<Record<string, unknown>> = [];
  const controller = timeoutController(store, (_url, init) => {
    sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>); // our own request body
    return new Promise<Response>((_resolve, reject) => {
      onAbort(init?.signal, () => reject(new DOMException('aborted', 'AbortError')));
    });
  });
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
  assert.equal(sent[0]?.['eventId'], SCAN_EVENT_ID);
  assert.equal(typeof sent[0]?.['deviceId'], 'string');
  assert.deepEqual((await store.queuedScans(10)).map((s) => s.eventId), [SCAN_EVENT_ID]);
});

test('an online admission that arrives after the offline decision is ignored and queues nothing more', async () => {
  const store = await loadedStore();
  const late: { answer: (() => void) | null } = { answer: null };
  const controller = timeoutController(store, (_url, init) =>
    new Promise<Response>((resolve, reject) => {
      onAbort(init?.signal, () => reject(new DOMException('aborted', 'AbortError')));
      late.answer = () => resolve(jsonResponse({ success: true, firstAdmission: true, ticket: {} }));
    })
  );
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via === 'offline' && outcome.result.kind, 'admitted');
  late.answer?.(); // the server's answer comes after the phone already decided
  assert.equal(await store.queueSize(), 1);
  assert.deepEqual((await store.queuedScans(10)).map((s) => s.eventId), [SCAN_EVENT_ID]);
  assert.deepEqual(await scan(store, EVENT_B), { kind: 'refused', code: 'already-checked-in' });
});

test('a list built on one day cannot admit the next day after midnight', async () => {
  const store = new MemoryDoorStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  await store.applyList(
    metaFor({ daySelectionTypes: ['day-visitor'], grantExpiresAt: '2027-09-25T02:00:00.000+02:00' }),
    [{ k, t: 'day-visitor', s: 'paid', d: '2027-09-25', c: [], x: false }],
    true
  );
  const afterMidnight = new Date('2027-09-25T00:30:00+02:00').getTime();
  const result = await scanOffline({
    store, rawScan: BOOKING_REF, eventId: EVENT_A, phoneNowMs: afterMidnight, sessionUid: UID,
  });
  assert.deepEqual(result, { kind: 'refused', code: 'wrong_day' });
});

// ---- review round 1 (R1 to R7, rulings b to d, delta params) ----

test('R1: two concurrent scans of one ticket admit once and queue once', async () => {
  const store = await loadedStore();
  const [a, b] = await Promise.all([scan(store, EVENT_A), scan(store, EVENT_B)]);
  const kinds = [a.kind, b.kind].sort();
  assert.deepEqual(kinds, ['admitted', 'refused']);
  assert.equal(await store.queueSize(), 1);
});

test('R2: a void that arrived after the decision is not overwritten by the admission', async () => {
  const store = await loadedStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  const stale = await store.getEntry(k);
  await store.applyList(
    metaFor({ cursor: 'c2' }),
    [{ k, t: 'day-visitor', s: 'void', d: null, c: [], x: false }],
    false
  );
  const guard = { version: 'old', effectiveMs: NOW_MS };
  const scanRow = {
    eventId: EVENT_A, k, outcome: 'admit' as const, day: '2027-09-24', deviceScannedAt: new Date(NOW_MS).toISOString(),
    clockOffsetMs: 0, scannedByUid: UID, listStamp: STAMP, scanProof: 'b'.repeat(64),
  };
  assert.equal(await store.recordScan(scanRow, stale, guard), 'stale');
  assert.equal((await store.getEntry(k))?.s, 'void');
  assert.equal(await store.queueSize(), 0);
});

test('R3: an unusable clock only warns; the scan still tries the server first', async () => {
  const store = await loadedStore();
  let asked = 0;
  const controller = controllerFor(store, async () => {
    asked += 1;
    return jsonResponse({ success: false, error: 'Ticket not found' }, 404);
  });
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via, 'online');
  assert.equal(asked, 1);
});

test('R6: a pull answered after sign-out writes nothing and the queue stays', async () => {
  const store = await loadedStore();
  await scan(store, EVENT_A);
  await store.setSignedOut(true);
  assert.equal(await store.readMeta(), null);
  await store.applyList(metaFor({ cursor: 'late' }), [], true);
  assert.equal(await store.readMeta(), null);
  assert.equal(await store.queueSize(), 1);
  await store.setSignedOut(false);
  assert.equal((await store.readMeta())?.cursor, 'c1');
});

test('R7: an online admission leaves the local mark, so the same ticket is refused offline', async () => {
  const store = await loadedStore();
  let online = true;
  const controller = controllerFor(store, async () => {
    if (!online) throw new TypeError('down');
    return jsonResponse({ success: true, firstAdmission: true, ticket: { day: '2027-09-24', ticketType: 'day-visitor' } });
  });
  assert.equal((await controller.scan(BOOKING_REF)).via, 'online');
  online = false;
  const again = await controller.scan(BOOKING_REF);
  assert.deepEqual(again, { via: 'offline', result: { kind: 'refused', code: 'already-checked-in' } });
});

test('ruling b: 401 asks to sign in, wipes the list, keeps the queue and queues nothing', async () => {
  const store = await loadedStore();
  store.queue.set(EVENT_A, {
    eventId: EVENT_A, k: 'f'.repeat(64), outcome: 'unknown', day: null, deviceScannedAt: new Date(NOW_MS).toISOString(),
    clockOffsetMs: 0, scannedByUid: UID, listStamp: STAMP, scanProof: 'b'.repeat(64),
  }); // a waiting refusal row: no admitted mark
  const controller = controllerFor(store, async () => jsonResponse({}, 401));
  assert.deepEqual(await controller.scan(BOOKING_REF), { via: 'none', reason: 'sign-in' });
  assert.equal(await store.readMeta(), null);
  assert.equal(await store.queueSize(), 1);
  assert.equal(controller.getState().signInNeeded, true);
});

test('ruling b: 429 stays online and decides nothing', async () => {
  const store = await loadedStore();
  const controller = controllerFor(store, async () => jsonResponse({}, 429));
  assert.deepEqual(await controller.scan(BOOKING_REF), { via: 'none', reason: 'busy' });
  assert.equal(controller.getState().mode, 'online');
  assert.equal(await store.queueSize(), 0);
});

test('ruling d: a clock set back never reopens the day: effective time stays at the high-water mark', async () => {
  const store = await loadedStore({ highWaterMs: NOW_MS + 3_600_000 });
  const result = await scanOffline({
    store, rawScan: BOOKING_REF, eventId: EVENT_A, phoneNowMs: NOW_MS - 3 * 3_600_000, sessionUid: UID,
  });
  assert.equal(result.kind, 'admitted');
  assert.equal((await store.readMeta())?.highWaterMs, NOW_MS + 3_600_000);
});

test('delta with other salt or iterations wipes the list (not the queue) and asks for a full list at once', async () => {
  const store = await loadedStore();
  await scan(store, EVENT_A);
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    urls.push(String(input));
    const full = urls.length > 1;
    return jsonResponse({ ...manifestBody(full), ...(full ? {} : { salt: 'ee'.repeat(16) }) });
  };
  const result = await pullList(depsWith(store, fetchImpl), UID);
  assert.equal(result.kind, 'ok');
  assert.equal(urls.length, 2);
  assert.equal((await store.readMeta())?.salt, SALT);
  assert.equal(await store.queueSize(), 1);
});

test('A: a mark survives a delta that lacks the admission and the upload acknowledgement', async () => {
  const store = await loadedStore();
  assert.equal((await scan(store, EVENT_A)).kind, 'admitted');
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  await store.removeScans([EVENT_A]); // acknowledged and gone from the queue
  const stale = { k, t: 'day-visitor', s: 'paid' as const, d: null, c: [], x: false };
  await store.applyList(metaFor({ cursor: 'c2' }), [stale], false);
  assert.deepEqual(await store.markedDays(k), ['2027-09-24']);
  assert.deepEqual(await scan(store, EVENT_B), { kind: 'refused', code: 'already-checked-in' });
});

test('A: marks of earlier days are pruned by day rollover', async () => {
  const store = await loadedStore();
  const { k } = await deriveDoorKeys(BOOKING_REF, SALT, ITERATIONS);
  await store.markAdmitted(k, '2027-09-23');
  await store.markAdmitted(k, '2027-09-24');
  await store.applyList(metaFor({ listDay: '2027-09-24', cursor: 'c2' }), [], false);
  assert.deepEqual(await store.markedDays(k), ['2027-09-24']);
  await store.applyList(metaFor({ listDay: '2027-09-25', cursor: 'c3' }), [], false);
  assert.deepEqual(await store.markedDays(k), []);
});

test('item 1: a salt change keeps the marks; the old key still refuses until the day ends', async () => {
  const store = await loadedStore();
  assert.equal((await scan(store, EVENT_A)).kind, 'admitted');
  const fresh = await deriveDoorKeys(BOOKING_REF, 'ee'.repeat(16), ITERATIONS);
  const entry = { k: fresh.k, t: 'day-visitor', s: 'paid' as const, d: null, c: [], x: false };
  await store.applyList(metaFor({ salt: 'ee'.repeat(16), cursor: 'c2' }), [entry], true);
  assert.deepEqual(await scan(store, EVENT_B), { kind: 'refused', code: 'already-checked-in' });
  assert.equal((await store.retiredParams()).length, 1);
  await store.applyList(metaFor({ salt: 'ee'.repeat(16), listDay: '2027-09-25', cursor: 'c3' }), [entry], true);
  assert.deepEqual(await store.retiredParams(), []);
});

test('A: an online scan of a marked ticket is answered here without asking the server', async () => {
  const store = await loadedStore();
  assert.equal((await scan(store, EVENT_A)).kind, 'admitted');
  let asked = 0;
  const controller = controllerFor(store, async () => {
    asked += 1;
    return jsonResponse({ success: true });
  });
  assert.deepEqual(await controller.scan(BOOKING_REF), {
    via: 'offline',
    result: { kind: 'refused', code: 'already-checked-in' },
  });
  assert.equal(asked, 0);
});

test('B: a 403 on the upload sets the marker, wipes the list and keeps the queue; a pull clears it', async () => {
  const store = await loadedStore();
  assert.equal((await scan(store, EVENT_A)).kind, 'admitted');
  const result = await uploadQueue(depsWith(store, async () => jsonResponse({}, 403)), 'door-1');
  assert.equal(result.kind, 'forbidden');
  assert.equal(store.signedOut, true);
  assert.equal(await store.readMeta(), null);
  assert.equal(await store.queueSize(), 1);
  assert.deepEqual(await scan(store, EVENT_B), { kind: 'cannot-decide' });
  const pulled = await pullList(depsWith(store, async () => jsonResponse(manifestBody(true))), UID);
  assert.equal(pulled.kind, 'ok');
  assert.equal(store.signedOut, false);
});

test('B: a controller start does not lift the signed-out marker', async () => {
  const store = await loadedStore();
  await store.setSignedOut(true);
  const controller = controllerFor(store, async () => {
    throw new TypeError('down');
  });
  await controller.start();
  controller.stop();
  assert.equal(store.signedOut, true);
});

test('D: a result with an unknown status keeps the event queued', async () => {
  const store = await loadedStore();
  assert.equal((await scan(store, EVENT_A)).kind, 'admitted');
  await uploadQueue(
    depsWith(store, async () => jsonResponse({ results: [{ eventId: EVENT_A, status: 'unknown-outcome' }] })),
    'door-1'
  );
  assert.equal(await store.queueSize(), 1);
  await uploadQueue(
    depsWith(store, async () => jsonResponse({ results: [{ eventId: EVENT_A, recorded: true, conflict: null }] })),
    'door-1'
  );
  assert.equal(await store.queueSize(), 0);
});

test('E: a JSON infra-error falls back offline at a 4xx status too', async () => {
  const store = await loadedStore();
  const controller = controllerFor(store, async () => jsonResponse({ code: 'infra-error' }, 424));
  const outcome = await controller.scan(BOOKING_REF);
  assert.equal(outcome.via, 'offline');
});

test('item 2: the page floor advances with the monotonic clock, so a clock set back cannot reopen a grant', async () => {
  const store = await loadedStore({ highWaterMs: new Date('2027-09-24T14:00:00Z').getTime() });
  const result = await scanOffline({
    store,
    rawScan: BOOKING_REF,
    eventId: EVENT_A,
    phoneNowMs: new Date('2027-09-24T01:00:00Z').getTime(),
    sessionUid: UID,
    floorMs: new Date('2027-09-25T01:00:00Z').getTime(),
  });
  assert.deepEqual(result, { kind: 'refused', code: 'offline-expired' });
});

test('item 3: a failed mark write keeps the server admission, holds the mark in memory and retries it', async () => {
  const store = await loadedStore();
  let online = true;
  const controller = controllerFor(store, async (input) => {
    if (!online) throw new TypeError('down');
    if (String(input) === MANIFEST_PATH) throw new TypeError('down');
    return jsonResponse({ success: true, firstAdmission: true, ticket: { day: '2027-09-24', ticketType: 'day-visitor' } });
  });
  store.failWrites = 'quota';
  assert.equal((await controller.scan(BOOKING_REF)).via, 'online');
  assert.equal(controller.getState().storageFailure, 'quota');
  assert.equal(store.marks.size, 0);
  online = false;
  assert.deepEqual((await controller.scan(BOOKING_REF)).via === 'offline', true);
  assert.equal(store.queue.size, 0);
  store.failWrites = null;
  await controller.start();
  controller.stop();
  assert.equal(store.marks.size, 1);
});

test('item 5: one upload round makes at most 8 requests and the halving carries on next round', async () => {
  const store = new MemoryDoorStore();
  for (let i = 1; i <= 200; i += 1) {
    const id = `q-${String(i).padStart(4, '0')}`;
    await store.recordScan(
      { eventId: id, k: 'f'.repeat(64), outcome: 'unknown', day: null, deviceScannedAt: new Date(NOW_MS + i).toISOString(), clockOffsetMs: 0, scannedByUid: UID, listStamp: STAMP, scanProof: 'b'.repeat(64) },
      null
    );
  }
  let requests = 0;
  const fetchImpl: typeof fetch = async () => {
    requests += 1;
    return jsonResponse({ error: 'invalid' }, 400);
  };
  const result = await uploadQueue(depsWith(store, fetchImpl), 'door-1');
  assert.equal(result.kind, 'capped');
  assert.equal(requests, 8);
  assert.equal(await store.queueSize(), 200);
});

test('item 6: Retry-After as an HTTP-date is honoured', async () => {
  const store = await loadedStore();
  const date = new Date(NOW_MS + 300_000).toUTCString();
  const fetchImpl: typeof fetch = async () => jsonResponse({}, 429, { 'Retry-After': date });
  const result = await pullList(depsWith(store, fetchImpl), UID);
  assert.deepEqual(result, { kind: 'rate-limited', retryAfterMs: 300_000 });
  const junk: typeof fetch = async () => jsonResponse({}, 429, { 'Retry-After': 'soon' });
  assert.deepEqual(await pullList(depsWith(store, junk), UID), { kind: 'rate-limited', retryAfterMs: 60_000 });
});

class UnreadableStore extends MemoryDoorStore {
  async readMeta(): Promise<never> {
    throw new StoreError('unavailable');
  }
}

test('item 8: with the store unusable, every scan still asks the server', async () => {
  const store = new UnreadableStore();
  let asked = 0;
  const controller = controllerFor(store, async () => {
    asked += 1;
    if (asked === 1) throw new TypeError('down');
    return jsonResponse({ success: true });
  });
  assert.equal((await controller.scan(BOOKING_REF)).via, 'offline');
  assert.equal((await controller.scan(BOOKING_REF)).via, 'online');
  assert.equal(asked, 2);
});

test('item 10: sign-in-needed is lifted only by a successful list pull', async () => {
  const store = await loadedStore();
  const controller = controllerFor(store, async () => jsonResponse({}, 401));
  await controller.scan(BOOKING_REF);
  assert.equal(controller.getState().signInNeeded, true);
  const offline = controllerFor(store, async () => {
    throw new TypeError('down');
  });
  await offline.start();
  offline.stop();
  assert.equal(offline.getState().signInNeeded, false); // a new page state: nothing known yet
  await controller.start();
  controller.stop();
  assert.equal(controller.getState().signInNeeded, true);
});
