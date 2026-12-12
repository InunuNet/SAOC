import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GENERIC_CODE_VERIFICATION_ERROR_MESSAGE,
  handleVendorRegistrationCodeVerification,
  VENDOR_REGISTRATION_SESSION_TTL_MS,
} from './vendor-registration-code-verify-handler.ts';

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

// round2 BUG 1: a vendor on the ~90 field form must not lose the session at minute 31.
test('registration session lasts 4 hours', () => {
  assert.equal(VENDOR_REGISTRATION_SESSION_TTL_MS, FOUR_HOURS_MS);
});

const NOW = new Date('2026-12-12T10:00:00.000Z');

function ipCapDeps(blocked: boolean) {
  const calls = { found: 0, failures: 0, verified: 0 };
  const deps = {
    now: NOW,
    rateLimitKey: 'k',
    getPriorAttempts: () => [],
    recordAttempt: () => undefined,
    findCandidates: async () => {
      calls.found += 1;
      return [];
    },
    verifyAtomically: async () => {
      calls.verified += 1;
      return { ok: false as const };
    },
    mintSession: () => ({ token: 't', expiresAt: NOW }),
    ipDailyLimit: {
      isBlocked: async () => blocked,
      recordFailure: async () => {
        calls.failures += 1;
      },
    },
  };
  return { deps, calls };
}

test('at the per-IP daily cap the reply is the generic 403 and nothing is looked up', async () => {
  const { deps, calls } = ipCapDeps(true);
  const result = await handleVendorRegistrationCodeVerification({ businessName: 'Acme', codeId: '1234' }, deps);
  assert.equal(result.status, 403);
  assert.equal(result.body.error, GENERIC_CODE_VERIFICATION_ERROR_MESSAGE);
  assert.deepEqual(calls, { found: 0, failures: 0, verified: 0 });
});

test('below the per-IP cap a failed code records one durable failure, same generic 403', async () => {
  const { deps, calls } = ipCapDeps(false);
  const result = await handleVendorRegistrationCodeVerification({ businessName: 'Acme', codeId: '1234' }, deps);
  assert.equal(result.status, 403);
  assert.equal(result.body.error, GENERIC_CODE_VERIFICATION_ERROR_MESSAGE);
  assert.equal(calls.failures, 1);
});

test('a correct code records no per-IP failure', async () => {
  const { deps, calls } = ipCapDeps(false);
  const result = await handleVendorRegistrationCodeVerification(
    { businessName: 'Acme', codeId: '1234' },
    { ...deps, verifyAtomically: async () => ({ ok: true as const, applicationId: 'a1' }) },
  );
  assert.equal(result.status, 200);
  assert.equal(calls.failures, 0);
});
