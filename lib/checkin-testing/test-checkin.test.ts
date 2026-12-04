import { testScanReference } from '@/lib/booking-ref-normalize';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { Timestamp } from 'firebase-admin/firestore';

import { isTestBookingRef, normalizeManualBookingRef } from '@/lib/booking-ref-normalize';
import { FakeFirestore } from '@/lib/checkin-testing/fake-firestore.test-helper';
import { checkInTestTicket } from '@/lib/checkin-testing/test-checkin';
import { buildDoorTestAttemptRecord, recordDoorTestAttempt } from '@/lib/checkin-testing/test-audit';

const REF = 'TEST-2027-ABCDEFGHJKMN';
const SHOW_START = new Date('2027-09-23T00:00:00+02:00');
const SHOW_END = new Date('2027-09-26T23:59:59+02:00');
const DURING_SHOW = new Date('2027-09-24T10:00:00+02:00');
const REHEARSAL = new Date('2027-06-10T10:00:00+02:00');

const ON_FOR_REHEARSAL = { on: true, startedAt: new Date('2027-06-10T09:00:00+02:00'), endsAt: new Date('2027-06-11T09:00:00+02:00') };
const ON_DURING_SHOW = { on: true, startedAt: new Date('2027-09-24T09:00:00+02:00'), endsAt: new Date('2027-09-25T09:00:00+02:00') };

const context = async () => ({ window: { startDate: SHOW_START, endDate: SHOW_END }, daySelectionTypes: ['day-visitor'], excludedDaysByType: {} });

function seedTicket(db: FakeFirestore, overrides: Record<string, unknown> = {}): void {
  db.seed('doorTestTickets', 'ticket1', {
    bookingRef: REF,
    env: 'beta',
    ticketType: 'weekend-pass',
    chosenDay: null,
    attendeeName: 'Test Person',
    attendeeEmail: 'person@example.org',
    status: 'paid',
    checkIns: null,
    checkedInAt: null,
    ...overrides,
  });
}

function deps(db: FakeFirestore, testing: unknown) {
  return { db: db.asFirestore(), getContext: context, readTesting: async () => testing };
}

test('TT6: a test scan with testing on admits, marks test, and writes only doorTestTickets', async () => {
  const db = new FakeFirestore();
  seedTicket(db);
  const result = await checkInTestTicket(REF, 'beta', REHEARSAL, deps(db, ON_FOR_REHEARSAL));
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.test, true);
  assert.equal(result.ok && 'attendeeEmail' in result.ticket, false, 'the door never sees the email');
  const stored = db.rows('doorTestTickets')[0].data;
  assert.equal(stored.status, 'checked-in');
  assert.ok(stored.checkedInAt instanceof Timestamp);
  assert.deepEqual([...db.writtenCollections], ['doorTestTickets']);
  for (const real of ['tickets', 'orders', 'checkinAttempts']) {
    assert.equal(db.readCollections.has(real), false);
    assert.equal(db.writtenCollections.has(real), false);
  }
  const again = await checkInTestTicket(REF, 'beta', REHEARSAL, deps(db, ON_FOR_REHEARSAL));
  assert.equal(again.ok, false);
  assert.equal(!again.ok && again.code, 'already-checked-in');
});

test('TT7: a test scan with testing off is refused test_ticket and writes nothing', async () => {
  const db = new FakeFirestore();
  seedTicket(db);
  const result = await checkInTestTicket(REF, 'beta', REHEARSAL, deps(db, null));
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, 'test_ticket');
  assert.equal(!result.ok && result.httpStatus, 403);
  assert.equal(db.rows('doorTestTickets')[0].data.status, 'paid');
});

test('TT8: a ticket issued on another environment is refused', async () => {
  const db = new FakeFirestore();
  seedTicket(db, { env: 'beta' });
  const result = await checkInTestTicket(REF, 'live', REHEARSAL, deps(db, ON_FOR_REHEARSAL));
  assert.equal(!result.ok && result.code, 'test_ticket');
  assert.equal(db.rows('doorTestTickets')[0].data.status, 'paid');
});

test('TT10: live, inside the real show window, is refused even with testing on', async () => {
  const db = new FakeFirestore();
  seedTicket(db, { env: 'live' });
  const result = await checkInTestTicket(REF, 'live', DURING_SHOW, deps(db, ON_DURING_SHOW));
  assert.equal(!result.ok && result.code, 'test_ticket');
  assert.equal(db.rows('doorTestTickets')[0].data.status, 'paid');
});

test('an unknown TEST reference is not-found, and a real reference is never a test reference', async () => {
  const db = new FakeFirestore();
  const result = await checkInTestTicket(REF, 'beta', REHEARSAL, deps(db, ON_FOR_REHEARSAL));
  assert.equal(!result.ok && result.code, 'not-found');
  assert.equal(isTestBookingRef('SAOC-2027-ABCDEFGHJKMN'), false);
  assert.equal(isTestBookingRef(normalizeManualBookingRef('abcdefghjkmn')), false);
  assert.equal(isTestBookingRef(normalizeManualBookingRef('test-2027-abcdefghjkmn')), true);
});

test('TT9/TT11: the real check-in, export, sold and pool code never names a test collection', () => {
  const root = new URL('../../', import.meta.url);
  for (const file of ['lib/checkin.ts', 'app/api/admin/export-csv/route.ts', 'lib/checkin-day-policy.ts']) {
    const source = readFileSync(new URL(file, root), 'utf8');
    assert.equal(/doorTest/.test(source), false, `${file} must not touch the test collections`);
  }
});

test('the door-test audit goes to doorTestAttempts only, with env and no email', async () => {
  const record = buildDoorTestAttemptRecord({
    env: 'beta',
    bookingRef: REF,
    outcome: 'admit',
    refusalReason: null,
    scannedByUid: 'door1',
    now: REHEARSAL,
  });
  assert.equal(record.env, 'beta');
  assert.equal(record.bookingRef, REF);
  assert.equal('attendeeEmail' in record, false);
  assert.equal(Object.values(record).some((value) => value === undefined), false);
  const db = new FakeFirestore();
  await recordDoorTestAttempt({ env: 'beta', bookingRef: REF, outcome: 'admit', refusalReason: null, scannedByUid: 'door1', now: REHEARSAL }, db.asFirestore());
  assert.deepEqual([...db.writtenCollections], ['doorTestAttempts']);
});

test('the scan router normalises before branching: look-alikes, case and padding reach the test path only', () => {
  const canonical = 'TEST-2027-0AAAAAAAAAA1';
  for (const typed of ['TEST-2027-OAAAAAAAAAAI', 'test-2027-oaaaaaaaaaai', '  TEST-2027-0AAAAAAAAAAL  ', canonical]) {
    assert.equal(testScanReference(typed), canonical, typed);
  }
  // Spaces or dashes inside the segment are not rewritten by the real lookup either, so no test ref.
  for (const typed of ['TEST-2027-0AAA AAAAAAA1', 'TEST-2027-0AAA-AAAAAAA1', 'TEST-2027-SHORT']) {
    assert.equal(testScanReference(typed), null, typed);
  }
  // A real reference, bare or prefixed, never reaches the test path.
  for (const typed of ['SAOC-2027-0AAAAAAAAAA1', '0aaaaaaaaaa1', 'oaaaaaaaaaai', '']) {
    assert.equal(testScanReference(typed), null, typed);
  }
});
