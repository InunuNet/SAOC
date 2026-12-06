// A live list pulled before the real show opens keeps its door-test entries; the phone must still
// refuse them once the real show is on (spec: live refuses every test ticket during the show).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';

import { openIndexedDbStore } from './idb-store';
import { scanOffline } from './offline-scan';
import { entry, fakeFetch, independent, json, manifest, UID } from './scanner-test-kit';
import { pullList } from './sync';

const REF_A = 'SAOC-2027-ABCDEFGHJKMN';
const KA = independent(REF_A, 'x').k;

import { decideTestTicketDoorAdmission } from '../checkin-testing/test-admission';

describe('a live list pulled before the real show opens does not admit test tickets inside the window', () => {
  // Real window from scripts/fix-show-dates-23-26-sept-2027.ts: 2027-09-23T09:00+02:00 to 2027-09-26T16:00+02:00.
  const LIVE_WINDOW = { startDate: '2027-09-23T07:00:00.000Z', endDate: '2027-09-26T14:00:00.000Z' };
  const PULL = Date.parse('2027-09-23T06:55:00.000Z'); // 08:55 SAST, five minutes before doors open
  const SCAN = Date.parse('2027-09-23T07:10:00.000Z'); // 09:10 SAST, inside the real show
  const LIVE_TESTING = { on: true, startedAt: '2027-09-23T05:00:00.000Z', endsAt: '2027-09-23T09:00:00.000Z' };
  it('the server refuses (real-show) and so does the offline phone', async () => {
    const server = decideTestTicketDoorAdmission({
      ticket: { env: 'live', ticketType: 'vip', status: 'paid', chosenDay: null, checkIns: null, checkedInAt: null },
      now: new Date(SCAN),
      testing: { on: true, startedAt: new Date(LIVE_TESTING.startedAt), endsAt: new Date(LIVE_TESTING.endsAt) },
      requestEnv: 'live',
      showWindow: { startDate: new Date(LIVE_WINDOW.startDate), endDate: new Date(LIVE_WINDOW.endDate) },
      requiresDaySelection: false,
    });
    const store = openIndexedDbStore(new IDBFactory());
    let now = PULL;
    const { fetchImpl } = fakeFetch(() =>
      json(manifest(PULL, { full: true, liveMode: true, window: LIVE_WINDOW, testing: LIVE_TESTING, entries: [entry({ k: KA, t: 'vip', z: true })] }))
    );
    assert.equal((await pullList({ store, fetchImpl, now: () => now }, UID)).kind, 'ok');
    now = SCAN; // venue signal gone: the controller is in offline mode and decides here
    const phone = await scanOffline({ store, rawScan: REF_A, eventId: 'e-live', phoneNowMs: now, sessionUid: UID });
    assert.equal(server.ok, false);
    assert.notEqual(phone.kind, 'admitted', 'a test ticket must not be admitted on live inside the real show window');
  });
});
