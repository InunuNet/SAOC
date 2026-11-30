// Regression test: the vendor-flow limits are a short rolling window that clears itself.
// Brad, 30 Nov 2026: testing with Lee-Ann kept locking them out for hours (5 wrong codes locked
// an application until an operator reissued it; the per-IP limiter also counted successes).
// Now: at most 10 failed code guesses per 15 minutes per application / per IP, a lock clears
// itself after 15 minutes, a correct code never counts, and the numbers live in one file
// (lib/vendor-lockout-limits.ts). A fake clock is used throughout; no network or Firestore.
//   npx tsx --test scripts/checks/regressions/vendor-lockout-rolling-window.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { VENDOR_LIMIT_MAX_ATTEMPTS, VENDOR_LIMIT_WINDOW_MS } from '../../../lib/vendor-lockout-limits.ts';
import {
  VENDOR_REGISTRATION_CODE_LOCK_THRESHOLD,
  verifyVendorRegistrationCodeAtomically,
} from '../../../lib/vendor-registration-code.ts';
import {
  handleVendorRegistrationCodeVerification,
} from '../../../lib/vendor-registration-code-verify-handler.ts';
import {
  VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_MAX_ATTEMPTS,
  VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_WINDOW_MS,
  createInMemoryVendorRegistrationCodeVerifyRateLimitStore,
} from '../../../lib/vendor-registration-code-verify-rate-limit.ts';
import {
  VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS,
  VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS,
  decideVendorRegistrationRateLimit,
} from '../../../lib/vendor-registration-rate-limit.ts';

const MINUTE_MS = 60 * 1000;
const T0 = new Date('2027-03-01T10:00:00Z');
const SLUG = 'orchidsbyann';
const CODE = '4821';
const WRONG = '0000';
const at = (minutes) => new Date(T0.getTime() + minutes * MINUTE_MS);

test('every vendor limiter reads the one constants file: 10 per 15 minutes', () => {
  assert.equal(VENDOR_LIMIT_MAX_ATTEMPTS, 10);
  assert.equal(VENDOR_LIMIT_WINDOW_MS, 15 * MINUTE_MS);
  assert.equal(VENDOR_REGISTRATION_CODE_LOCK_THRESHOLD, VENDOR_LIMIT_MAX_ATTEMPTS);
  assert.equal(VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_MAX_ATTEMPTS, VENDOR_LIMIT_MAX_ATTEMPTS);
  assert.equal(VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_WINDOW_MS, VENDOR_LIMIT_WINDOW_MS);
  assert.equal(VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS, VENDOR_LIMIT_MAX_ATTEMPTS);
  assert.equal(VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS, VENDOR_LIMIT_WINDOW_MS);
});

// ---- per-application lock (Firestore), fake clock ------------------------------------------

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
  registrationCodeFailedAttempts: 0,
});

const toCandidate = (id, data) => ({
  id,
  status: data.status,
  registrationCodeId: data.registrationCodeId,
  registrationCodeNameSlug: data.registrationCodeNameSlug,
  registrationCodeExpiresAt: data.registrationCodeExpiresAt,
  registrationCodeConsumedAt: data.registrationTokenConsumedAt,
  registrationCodeLockedAt: data.registrationCodeLockedAt,
});

const guess = (db, typedCodeId, now) =>
  verifyVendorRegistrationCodeAtomically(
    db,
    [{ id: 'app1', ref: { id: 'app1' } }],
    { typedNameSlug: SLUG, typedCodeId },
    now,
    { toCandidate, attemptedAt: now },
  );

async function tenWrongGuessesOneMinuteApart(db) {
  for (let i = 0; i < VENDOR_LIMIT_MAX_ATTEMPTS; i += 1) {
    assert.equal((await guess(db, WRONG, at(i))).ok, false);
  }
}

test('10 wrong guesses are allowed; the 11th is blocked even with the correct code', async () => {
  const { db, store } = fakeFirestore(baseDoc());
  await tenWrongGuessesOneMinuteApart(db);
  assert.ok(store.data.registrationCodeLockedAt, 'the 10th failure stamps the lock');
  assert.equal((await guess(db, CODE, at(10))).ok, false, '11th, correct code, is blocked');
});

test('the lock clears itself 15 minutes after the failure that caused it', async () => {
  const { db } = fakeFirestore(baseDoc());
  await tenWrongGuessesOneMinuteApart(db);
  const lockedAt = at(VENDOR_LIMIT_MAX_ATTEMPTS - 1);
  const justBefore = new Date(lockedAt.getTime() + VENDOR_LIMIT_WINDOW_MS - 1);
  assert.equal((await guess(db, CODE, justBefore)).ok, false, '1 ms before expiry: still locked');
  const expired = new Date(lockedAt.getTime() + VENDOR_LIMIT_WINDOW_MS);
  assert.equal((await guess(db, CODE, expired)).ok, true, 'at 15 minutes: correct code verifies');
});

test('guesses made while locked neither write nor extend the lock', async () => {
  const { db, store } = fakeFirestore(baseDoc());
  await tenWrongGuessesOneMinuteApart(db);
  const writesWhenLocked = store.writes;
  const lockedAt = store.data.registrationCodeLockedAt;
  for (let i = 0; i < 5; i += 1) await guess(db, WRONG, at(11 + i));
  assert.equal(store.writes, writesWhenLocked);
  assert.equal(store.data.registrationCodeLockedAt, lockedAt);
});

test('failures roll off: 9 wrong, a 16-minute pause, then one more does not lock', async () => {
  const { db, store } = fakeFirestore(baseDoc());
  for (let i = 0; i < VENDOR_LIMIT_MAX_ATTEMPTS - 1; i += 1) await guess(db, WRONG, at(i));
  await guess(db, WRONG, at(8 + 16));
  assert.equal(store.data.registrationCodeLockedAt, null);
  assert.equal(store.data.registrationCodeFailedAttempts, 1);
});

test('a correct code writes nothing, so successes never count', async () => {
  const { db, store } = fakeFirestore(baseDoc());
  for (let i = 0; i < 25; i += 1) assert.equal((await guess(db, CODE, at(i))).ok, true);
  assert.equal(store.writes, 0);
});

test('a legacy no-expiry lock from hours ago no longer blocks', async () => {
  const { db } = fakeFirestore({
    ...baseDoc(),
    registrationCodeFailedAttempts: 5,
    registrationCodeLockedAt: new Date(T0.getTime() - 6 * 60 * MINUTE_MS),
  });
  assert.equal((await guess(db, CODE, T0)).ok, true);
});

// ---- per-IP limiter (in-memory), fake clock ------------------------------------------------

function ipHandlerHarness() {
  const store = createInMemoryVendorRegistrationCodeVerifyRateLimitStore();
  return (now, outcomeOk) =>
    handleVendorRegistrationCodeVerification(
      { businessName: 'Orchids by Ann', codeId: WRONG },
      {
        now,
        rateLimitKey: 'ip:203.0.113.5',
        getPriorAttempts: (key) => store.getPriorAttempts(key),
        recordAttempt: (key, when) => store.recordAttempt(key, when),
        findCandidates: async () => [],
        verifyAtomically: async () =>
          outcomeOk ? { ok: true, applicationId: 'app1' } : { ok: false },
        mintSession: () => ({ token: 'session', expiresAt: new Date(now.getTime() + MINUTE_MS) }),
      },
    );
}

test('per IP: 10 failed attempts return 403, the 11th returns 429, cleared after 15 minutes', async () => {
  const attempt = ipHandlerHarness();
  for (let i = 0; i < VENDOR_LIMIT_MAX_ATTEMPTS; i += 1) {
    assert.equal((await attempt(at(i), false)).status, 403);
  }
  assert.equal((await attempt(at(10), false)).status, 429);
  assert.equal((await attempt(at(10), true)).status, 429, 'blocked even for a correct code');
  const clearedAt = new Date(at(0).getTime() + VENDOR_LIMIT_WINDOW_MS);
  assert.equal((await attempt(clearedAt, true)).status, 200);
});

test('per IP: successful logins never count', async () => {
  const attempt = ipHandlerHarness();
  for (let i = 0; i < 40; i += 1) assert.equal((await attempt(at(i % 5), true)).status, 200);
  assert.equal((await attempt(at(6), false)).status, 403);
});

// ---- full registration submit limiter -------------------------------------------------------

test('registration submit: 10 allowed per IP, the 11th blocked, allowed again after 15 minutes', () => {
  const key = 'vendor-register-ip:203.0.113.5';
  const prior = [];
  for (let i = 0; i < VENDOR_LIMIT_MAX_ATTEMPTS; i += 1) {
    assert.equal(decideVendorRegistrationRateLimit(key, at(i), prior).allowed, true);
    prior.push({ key, at: at(i) });
  }
  assert.equal(decideVendorRegistrationRateLimit(key, at(10), prior).allowed, false);
  const cleared = new Date(at(0).getTime() + VENDOR_LIMIT_WINDOW_MS + MINUTE_MS * 10);
  assert.equal(decideVendorRegistrationRateLimit(key, cleared, prior).allowed, true);
});

test('the short application route keeps an hourly cap of 10 per IP, apart from the code limits', async () => {
  const limits = await import('../../../lib/vendor-lockout-limits.ts');
  assert.equal(limits.VENDOR_APPLY_MAX_ATTEMPTS, 10);
  assert.equal(limits.VENDOR_APPLY_WINDOW_MS, 60 * 60 * 1000);
  assert.equal(limits.VENDOR_LIMIT_WINDOW_MS, 15 * 60 * 1000);
});
