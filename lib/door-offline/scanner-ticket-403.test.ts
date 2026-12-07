// A 403 from the check-in route that carries its own ticket code (wrong_day, test_ticket) is the
// door's answer about the ticket (#344), never a lost session: it must not sign the phone out or
// wipe the list. A bare or auth-coded 403 still does (spec R7).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BATCH_PATH, MANIFEST_PATH } from './sync';
import {
  FakeTimers,
  REF,
  T0,
  controllerFor,
  entry,
  fakeFetch,
  json,
  manifest,
  seeded,
  settle,
  v1,
} from './scanner-test-kit';

async function scanWith403(body: unknown | undefined) {
  const store = await seeded([entry()]);
  const timers = new FakeTimers();
  timers.now = T0;
  const { fetchImpl } = fakeFetch((url) => {
    if (url.startsWith(MANIFEST_PATH)) return json(manifest(timers.now, { full: false, entries: [] }));
    if (url === BATCH_PATH) return json({ results: [] });
    return body === undefined ? new Response('', { status: 403 }) : json(body, 403);
  });
  const controller = controllerFor(store, timers, fetchImpl);
  await controller.start();
  await settle();
  const outcome = await controller.scan(REF);
  const state = await v1(store).readState();
  return { outcome, state };
}

test('a 403 carrying a ticket code is the online answer: no sign-out, list kept', async () => {
  for (const code of ['wrong_day', 'test_ticket']) {
    const { outcome, state } = await scanWith403({ success: false, code, error: 'refused' });
    assert.equal(outcome.via, 'online', code);
    assert.equal(state.signedOut, false, code);
    assert.notEqual(state.meta, null, code);
  }
});

test('a bare 403 and an auth-coded 403 still sign the phone out', async () => {
  for (const body of [undefined, { success: false, code: 'not-authorized', error: 'Forbidden' }]) {
    const { outcome, state } = await scanWith403(body);
    assert.deepEqual(outcome, { via: 'none', reason: 'sign-in' });
    assert.equal(state.signedOut, true);
    assert.equal(state.meta, null);
  }
});
