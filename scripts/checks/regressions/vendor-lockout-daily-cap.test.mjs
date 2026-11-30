// Regression test: the daily ceiling on wrong vendor codes per application. Codes are 4 digits,
// so 10 per 15 minutes alone would allow about 960 guesses a day (Brad, 30 Nov 2026). On top of
// that rule: at most 30 failures per rolling 24 hours per APPLICATION (not per IP). A fake
// clock is used; no network or Firestore.
//   npx tsx --test scripts/checks/regressions/vendor-lockout-daily-cap.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VENDOR_DAILY_MAX_FAILURES,
  VENDOR_DAILY_WINDOW_MS,
  VENDOR_LIMIT_WINDOW_MS,
} from '../../../lib/vendor-lockout-limits.ts';
import { verifyVendorRegistrationCodeAtomically } from '../../../lib/vendor-registration-code.ts';

const MINUTE_MS = 60 * 1000;
const T0 = new Date('2027-03-01T10:00:00Z');
const SLUG = 'orchidsbyann';
const CODE = '4821';
const WRONG = '0000';
// Just over the 15-minute window, so the short rule never trips and only the daily cap acts.
const SPACING_MS = VENDOR_LIMIT_WINDOW_MS + MINUTE_MS;
const at = (i) => new Date(T0.getTime() + i * SPACING_MS);

function fakeFirestore(initial) {
  const store = { data: { ...initial }, writes: 0 };
  const db = {
    runTransaction: async (fn) =>
      fn({
        get: async () => ({ exists: true, data: () => ({ ...store.data }) }),
        update: (_ref, patch) => {
          for (const value of Object.values(patch)) assert.notEqual(value, undefined);
          store.data = { ...store.data, ...patch };
          store.writes += 1;
        },
      }),
  };
  return { db, store };
}

const baseDoc = () => ({
  status: 'approved',
  registrationCodeId: CODE,
  registrationCodeNameSlug: SLUG,
  registrationCodeExpiresAt: new Date('2027-03-10T00:00:00Z'),
  registrationTokenConsumedAt: null,
  registrationCodeLockedAt: null,
});

const toCandidate = (id, data) => ({
  id,
  status: data.status,
  registrationCodeId: data.registrationCodeId,
  registrationCodeNameSlug: data.registrationCodeNameSlug,
  registrationCodeExpiresAt: data.registrationCodeExpiresAt,
  registrationCodeConsumedAt: data.registrationTokenConsumedAt,
  registrationCodeLockedAt: data.registrationCodeLockedAt,
  registrationCodeDailyFailureTimes: data.registrationCodeDailyFailureTimes ?? null,
});

const guess = (db, typedCodeId, now) =>
  verifyVendorRegistrationCodeAtomically(
    db,
    [{ id: 'app1', ref: { id: 'app1' } }],
    { typedNameSlug: SLUG, typedCodeId },
    now,
    { toCandidate, attemptedAt: now },
  );

async function thirtyWrongGuesses(db) {
  for (let i = 0; i < VENDOR_DAILY_MAX_FAILURES; i += 1) {
    assert.equal((await guess(db, WRONG, at(i))).ok, false);
  }
}

test('the daily cap is 30 failures per rolling 24 hours, in the one constants file', () => {
  assert.equal(VENDOR_DAILY_MAX_FAILURES, 30);
  assert.equal(VENDOR_DAILY_WINDOW_MS, 24 * 60 * MINUTE_MS);
});

test('30 spaced wrong guesses are allowed; the 31st is blocked even with the correct code', async () => {
  const { db, store } = fakeFirestore(baseDoc());
  await thirtyWrongGuesses(db);
  assert.equal(store.data.registrationCodeDailyFailureTimes.length, VENDOR_DAILY_MAX_FAILURES);
  const next = at(VENDOR_DAILY_MAX_FAILURES);
  assert.equal((await guess(db, CODE, next)).ok, false, 'correct code refused at the cap');
});

test('guesses at the cap write nothing', async () => {
  const { db, store } = fakeFirestore(baseDoc());
  await thirtyWrongGuesses(db);
  const writes = store.writes;
  await guess(db, WRONG, at(VENDOR_DAILY_MAX_FAILURES));
  assert.equal(store.writes, writes);
});

test('the cap clears when the oldest failure leaves the 24 hour window', async () => {
  const { db } = fakeFirestore(baseDoc());
  await thirtyWrongGuesses(db);
  const firstFailure = at(0).getTime();
  const justBefore = new Date(firstFailure + VENDOR_DAILY_WINDOW_MS - 1);
  assert.equal((await guess(db, CODE, justBefore)).ok, false, '1 ms early: still capped');
  const cleared = new Date(firstFailure + VENDOR_DAILY_WINDOW_MS);
  assert.equal((await guess(db, CODE, cleared)).ok, true, 'oldest failure rolled off');
});

test('failures older than 24 hours never count towards the cap', async () => {
  const stale = Array.from({ length: VENDOR_DAILY_MAX_FAILURES }, (_, i) => T0.getTime() + i);
  const { db } = fakeFirestore({ ...baseDoc(), registrationCodeDailyFailureTimes: stale });
  const later = new Date(T0.getTime() + VENDOR_DAILY_WINDOW_MS + MINUTE_MS);
  assert.equal((await guess(db, CODE, later)).ok, true);
});

test('a correct code writes nothing, so successes never count towards the cap', async () => {
  const { db, store } = fakeFirestore(baseDoc());
  for (let i = 0; i < 40; i += 1) assert.equal((await guess(db, CODE, at(i))).ok, true);
  assert.equal(store.writes, 0);
});
