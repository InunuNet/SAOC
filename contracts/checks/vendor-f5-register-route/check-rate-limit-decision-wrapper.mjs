#!/usr/bin/env node
// F5 (vendor-registration) — design constraint 3: decideVendorRegistrationRateLimit() delegates
// to the REAL decideRateLimit() (lib/resend-rate-limit.ts, F6/ticketing-foundation) with
// vendor-specific constants (VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS = 10,
// VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS = 15 minutes; Brad, 30 Nov 2026, was 3 per hour -- both
// now come from lib/vendor-lockout-limits.ts) as overrides — not a reimplementation of the
// sliding-window arithmetic, and not a silent re-export/alias of RESEND_RATE_LIMIT_MAX_ATTEMPTS
// (5)/RESEND_RATE_LIMIT_WINDOW_MS: it is its own, more permissive, constant.
//
// Run as: npx tsx contracts/checks/vendor-f5-register-route/check-rate-limit-decision-wrapper.mjs

import {
  decideVendorRegistrationRateLimit,
  VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS,
  VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS,
} from '../../../lib/vendor-registration-rate-limit.ts';
import { RESEND_RATE_LIMIT_MAX_ATTEMPTS } from '../../../lib/resend-rate-limit.ts';

const failures = [];
const NOW = new Date('2027-01-05T12:00:00Z');
const KEY = 'vendor-register-ip:203.0.113.5';
const OTHER_KEY = 'vendor-register-ip:198.51.100.7';

// n attempt times inside the 15-minute window before NOW (one per minute, newest 1 minute ago).
const recentTimes = (n) =>
  Array.from({ length: n }, (_, i) => new Date(NOW.getTime() - (i + 1) * 60 * 1000).toISOString());

function attemptsAt(key, timestamps) {
  return timestamps.map((iso) => ({ key, at: new Date(iso) }));
}

// (1) The MAX_ATTEMPTS constant itself must be 10 (Brad, 30 Nov 2026; one number in lib/vendor-lockout-limits.ts).
if (VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS !== 10) {
  failures.push(
    `(1) VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS is ${VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS}, expected 10.`,
  );
}

// (2) Ten prior attempts for one key: the 10th attempt is allowed (attemptsInWindow 9 < 10),
// and the boundary is exactly at MAX_ATTEMPTS — with ten PRIOR attempts already recorded, an
// ELEVENTH call must be refused, with a non-null retryAfterMs.
{
  const tenPrior = attemptsAt(KEY, recentTimes(10));
  const fourthDecision = decideVendorRegistrationRateLimit(KEY, NOW, tenPrior);
  if (fourthDecision.allowed !== false) {
    failures.push(
      `(2) with 10 prior attempts already recorded for the same key, the 11th call must be refused ` +
        `(allowed:false), got allowed:${fourthDecision.allowed}.`,
    );
  }
  if (fourthDecision.retryAfterMs === null || fourthDecision.retryAfterMs === undefined) {
    failures.push('(2) a refused decision must carry a non-null retryAfterMs.');
  }

  // The 10th attempt itself (only 9 prior recorded) must be allowed.
  const twoPrior = attemptsAt(KEY, recentTimes(9));
  const thirdDecision = decideVendorRegistrationRateLimit(KEY, NOW, twoPrior);
  if (thirdDecision.allowed !== true) {
    failures.push(
      `(2) with only 9 prior attempts recorded, the 10th call must be allowed, got allowed:${thirdDecision.allowed}.`,
    );
  }
}

// (3) A DIFFERENT key with the identical priorAttempts array remains fully allowed — the
// decision is keyed, not global.
{
  const tenPriorForKey = attemptsAt(KEY, recentTimes(10));
  const otherKeyDecision = decideVendorRegistrationRateLimit(OTHER_KEY, NOW, tenPriorForKey);
  if (otherKeyDecision.allowed !== true) {
    failures.push(
      `(3) a different key with an identical-looking priorAttempts array (all entries keyed to ` +
        `the FIRST key) must remain allowed, got allowed:${otherKeyDecision.allowed}.`,
    );
  }
}

// (4) An attempt older than VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS is excluded from the count —
// a key whose only prior attempts have aged out is allowed again.
{
  const agedOutAt = new Date(NOW.getTime() - VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS - 60 * 1000);
  const agedOutAttempts = Array.from({ length: 10 }, () => ({ key: KEY, at: agedOutAt }));
  const decision = decideVendorRegistrationRateLimit(KEY, NOW, agedOutAttempts);
  if (decision.allowed !== true) {
    failures.push(
      `(4) ten attempts older than the window must be excluded from the count, leaving the key ` +
        `allowed again, got allowed:${decision.allowed}, attemptsInWindow:${decision.attemptsInWindow}.`,
    );
  }
  if (decision.attemptsInWindow !== 0) {
    failures.push(`(4) expected attemptsInWindow 0 for entirely aged-out attempts, got ${decision.attemptsInWindow}.`);
  }
}

// (5) Not a silent re-export/alias of the resend-my-tickets constants: the vendor limit is its
// own constant and is deliberately MORE permissive than RESEND_RATE_LIMIT_MAX_ATTEMPTS (5), so a
// vendor with 5 prior attempts (which the resend limiter would refuse) is still allowed.
{
  const fivePrior = attemptsAt(KEY, recentTimes(RESEND_RATE_LIMIT_MAX_ATTEMPTS));
  const vendorDecision = decideVendorRegistrationRateLimit(KEY, NOW, fivePrior);
  if (vendorDecision.allowed !== true) {
    failures.push(
      `(5) decideVendorRegistrationRateLimit must allow ${RESEND_RATE_LIMIT_MAX_ATTEMPTS} prior attempts under its OWN ` +
        `(10) constant -- if it were an alias for RESEND_RATE_LIMIT_MAX_ATTEMPTS it would have refused, got ` +
        `allowed:${vendorDecision.allowed}.`,
    );
  }
}

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.error(`\n${failures.length} assertion(s) failed.`);
  process.exit(1);
}

console.log(
  'PASS: decideVendorRegistrationRateLimit() enforces exactly VENDOR_REGISTER_RATE_LIMIT_MAX_ATTEMPTS ' +
    '(10) per key, is keyed (a different key with the identical raw attempts array stays allowed), ' +
    'excludes attempts older than VENDOR_REGISTER_RATE_LIMIT_WINDOW_MS, and is not an alias for ' +
    'RESEND_RATE_LIMIT_MAX_ATTEMPTS (5).',
);
process.exit(0);
