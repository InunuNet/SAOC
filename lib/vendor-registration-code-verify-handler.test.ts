import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GENERIC_CODE_VERIFICATION_ERROR_MESSAGE,
  handleVendorRegistrationCodeVerification,
  IP_CAP_MESSAGE,
  VENDOR_REGISTRATION_SESSION_TTL_MS,
} from './vendor-registration-code-verify-handler.ts';

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

// round2 BUG 1: a vendor on the ~90 field form must not lose the session at minute 31.
test('registration session lasts 4 hours', () => {
  assert.equal(VENDOR_REGISTRATION_SESSION_TTL_MS, FOUR_HOURS_MS);
});

const NOW = new Date('2026-12-12T10:00:00.000Z');

const IP_CAP = 20;

/** Fake guard with the same contract as the route's: one synchronous check-and-take per call, so
 *  overlapping requests are decided one at a time exactly as a Firestore transaction would. */
function ipGuardDeps(startCount: number) {
  const state = { count: startCount, lookups: 0, verified: 0, released: 0 };
  const deps = {
    now: NOW,
    rateLimitKey: 'k',
    getPriorAttempts: () => [],
    recordAttempt: () => undefined,
    findCandidates: async () => {
      state.lookups += 1;
      return [];
    },
    verifyAtomically: async () => {
      state.verified += 1;
      await Promise.resolve();
      return { ok: false as const };
    },
    mintSession: () => ({ token: 't', expiresAt: NOW }),
    ipFailureGuard: {
      reserve: async () => {
        if (state.count >= IP_CAP) return 'blocked' as const;
        state.count += 1;
        return 'held' as const;
      },
      release: async () => {
        state.count -= 1;
        state.released += 1;
      },
    },
  };
  return { deps, state };
}

const GUESS = { businessName: 'Acme', codeId: '1234' };

test('at the per-IP hourly cap the reply is a plain 429 wait message and nothing is looked up', async () => {
  const { deps, state } = ipGuardDeps(IP_CAP);
  const result = await handleVendorRegistrationCodeVerification(GUESS, deps);
  assert.equal(result.status, 429);
  assert.equal(result.body.error, IP_CAP_MESSAGE);
  assert.equal(state.lookups, 0);
  assert.equal(state.verified, 0);
});

test('below the cap a wrong code keeps its reserved slot and gets the same generic 403', async () => {
  const { deps, state } = ipGuardDeps(0);
  const result = await handleVendorRegistrationCodeVerification(GUESS, deps);
  assert.equal(result.status, 403);
  assert.equal(result.body.error, GENERIC_CODE_VERIFICATION_ERROR_MESSAGE);
  assert.equal(state.count, 1);
  assert.equal(state.released, 0);
});

test('a correct code refunds its slot', async () => {
  const { deps, state } = ipGuardDeps(5);
  const result = await handleVendorRegistrationCodeVerification(GUESS, {
    ...deps,
    verifyAtomically: async () => ({ ok: true as const, applicationId: 'a1' }),
  });
  assert.equal(result.status, 200);
  assert.equal(state.count, 5);
  assert.equal(state.released, 1);
});

test('overlapping wrong guesses at count 19: at most one is checked', async () => {
  const { deps, state } = ipGuardDeps(IP_CAP - 1);
  const results = await Promise.all(
    Array.from({ length: 10 }, () => handleVendorRegistrationCodeVerification(GUESS, deps)),
  );
  assert.equal(state.verified, 1);
  assert.equal(state.count, IP_CAP);
  assert.equal(results.filter((result) => result.status === 403).length, 1);
  assert.equal(results.filter((result) => result.status === 429).length, 9);
});

test('an unavailable store (unchecked) lets the guess through and refunds nothing', async () => {
  const { deps, state } = ipGuardDeps(0);
  const result = await handleVendorRegistrationCodeVerification(GUESS, {
    ...deps,
    ipFailureGuard: { reserve: async () => 'unchecked' as const, release: deps.ipFailureGuard.release },
    verifyAtomically: async () => ({ ok: true as const, applicationId: 'a1' }),
  });
  assert.equal(result.status, 200);
  assert.equal(state.released, 0);
});
