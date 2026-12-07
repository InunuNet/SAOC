// QA round 1 on #330: a 200 that is not a check-in answer decides nothing, an expired grant shows
// as a list that is no longer ready, and scans of one millisecond upload in the order they were made.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

import { openIndexedDbStore } from './idb-store';
import { scanOffline } from './offline-scan';
import { BATCH_PATH, MANIFEST_PATH } from './sync';
import {
  FakeTimers,
  HOUR,
  KEY,
  REF,
  T0,
  UID,
  controllerFor,
  entry,
  fakeFetch,
  json,
  meta,
  seeded,
  settle,
} from './scanner-test-kit';

const PORTAL_BODIES: Array<[string, () => Response]> = [
  ['json that is not a check-in answer', () => json({ login: 'captive portal' })],
  ['html', () => new Response('<html>Sign in to Wi-Fi</html>', { status: 200, headers: { 'content-type': 'text/html' } })],
  ['empty', () => new Response('', { status: 200 })],
  ['success as a string', () => json({ success: 'true' })],
];

for (const [name, answer] of PORTAL_BODIES) {
  test(`a 200 with ${name} is no decision: the phone decides from its list and queues`, async () => {
    const store = await seeded([entry()]);
    const timers = new FakeTimers();
    const { fetchImpl } = fakeFetch((url) => {
      if (url.startsWith(MANIFEST_PATH)) return json({}, 503);
      if (url === BATCH_PATH) return json({ results: [] });
      return answer();
    });
    const controller = controllerFor(store, timers, fetchImpl);
    await controller.start();
    await settle();
    const outcome = await controller.scan(REF);
    assert.equal(outcome.via, 'offline');
    assert.equal(await store.queueSize(), 1);
  });
}

test('an expired offline grant makes the list not ready', async () => {
  const store = await seeded([entry()], T0 - 7 * HOUR); // grant ended an hour ago
  const timers = new FakeTimers();
  const { fetchImpl } = fakeFetch(() => json({}, 503));
  const controller = controllerFor(store, timers, fetchImpl);
  await controller.start();
  await settle();
  assert.equal(controller.getState().listReady, false);
});

test('a live grant keeps the list ready', async () => {
  const store = await seeded([entry()], T0);
  const timers = new FakeTimers();
  const { fetchImpl } = fakeFetch(() => json({}, 503));
  const controller = controllerFor(store, timers, fetchImpl);
  await controller.start();
  await settle();
  assert.equal(controller.getState().listReady, true);
});

test('IndexedDB queue: scans in one millisecond come back in scan order, and carry no counter', async () => {
  const store = openIndexedDbStore(new IDBFactory());
  await store.applyList({ meta: meta(T0), entries: [entry()], full: true, signedOutAtStart: false });
  for (const eventId of ['zzzz-first', 'aaaa-second', 'mmmm-third']) {
    await scanOffline({ store, rawScan: REF, eventId, phoneNowMs: T0, sessionUid: UID });
  }
  const rows = await store.queuedScans(10);
  assert.deepEqual(rows.map((row) => row.eventId), ['zzzz-first', 'aaaa-second', 'mmmm-third']);
  assert.ok(rows.every((row) => !('seq' in row)));
  assert.ok(rows.every((row) => row.k === KEY));
});
