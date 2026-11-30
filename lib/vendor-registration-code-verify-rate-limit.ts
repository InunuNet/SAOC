/**
 * Rate-limit decision wrapper for POST /api/vendors/register/verify-code (mission
 * vendor-gated-registration-flow, M4/F23). A NEW sibling module to
 * lib/vendor-registration-rate-limit.ts, not a mutation of it -- that limiter guards the
 * one-shot full registration submission; this one guards the human-readable code guessing
 * surface and needs its own key namespace. Tuning lives in lib/vendor-lockout-limits.ts (10 failed attempts
 * per 15 minutes; was 10 per hour, counting successes too). Deliberately thin: delegates
 * to the REAL decideRateLimit() (lib/resend-rate-limit.ts) -- no sliding-window arithmetic is
 * reimplemented here.
 *
 * This is documented as a SECONDARY, best-effort deterrent (spoofable x-forwarded-for,
 * in-memory/not cross-instance -- same caveat as lib/vendor-registration-rate-limit.ts's own).
 * The load-bearing control against guessing is the per-application lockout in
 * lib/vendor-registration-code.ts, which this limiter does not replace.
 */

import { decideRateLimit, type RateLimitDecision } from './resend-rate-limit.ts';
import { VENDOR_LIMIT_MAX_ATTEMPTS, VENDOR_LIMIT_WINDOW_MS } from './vendor-lockout-limits.ts';

export const VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_MAX_ATTEMPTS = VENDOR_LIMIT_MAX_ATTEMPTS;

export const VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_WINDOW_MS = VENDOR_LIMIT_WINDOW_MS;

export interface VendorRegistrationCodeVerifyAttemptRecord {
  key: string;
  at: Date;
}

export function decideVendorRegistrationCodeVerifyRateLimit(
  key: string,
  now: Date,
  priorAttempts: VendorRegistrationCodeVerifyAttemptRecord[],
): RateLimitDecision {
  return decideRateLimit({
    key,
    now,
    priorAttempts,
    maxAttempts: VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_MAX_ATTEMPTS,
    windowMs: VENDOR_REGISTER_CODE_VERIFY_RATE_LIMIT_WINDOW_MS,
  });
}

export interface VendorRegistrationCodeVerifyRateLimitStore {
  getPriorAttempts(key: string): VendorRegistrationCodeVerifyAttemptRecord[];
  recordAttempt(key: string, at: Date): void;
}

/**
 * The only impure piece of this module: a module-level array wrapped in the two store
 * methods. Not persistent across cold starts or multiple Firebase App Hosting instances --
 * same documented caveat as lib/vendor-registration-rate-limit.ts's own in-memory store.
 */
export function createInMemoryVendorRegistrationCodeVerifyRateLimitStore(): VendorRegistrationCodeVerifyRateLimitStore {
  const attempts: VendorRegistrationCodeVerifyAttemptRecord[] = [];

  return {
    getPriorAttempts(key: string): VendorRegistrationCodeVerifyAttemptRecord[] {
      return attempts.filter((attempt) => attempt.key === key);
    },
    recordAttempt(key: string, at: Date): void {
      attempts.push({ key, at });
    },
  };
}
