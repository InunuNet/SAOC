import { VENDOR_LIMIT_WINDOW_MS } from './vendor-lockout-limits';

/**
 * Round 2 BUG 16 -- the admin drawer showed "Locked" for as long as `registrationCodeLockedAt`
 * was set, but the lock only lasts VENDOR_LIMIT_WINDOW_MS (15 minutes, the same value as
 * VENDOR_REGISTRATION_CODE_LOCK_MS in lib/vendor-registration-code.ts, which is not imported
 * here because it pulls in node:crypto and this runs in a client component).
 */
export function isCodeLockInForce(
  lockedAt: Date | string | null | undefined,
  now: Date,
): boolean {
  if (!lockedAt) return false;
  const stampedMs = new Date(lockedAt).getTime();
  if (Number.isNaN(stampedMs)) return false;
  return now.getTime() < stampedMs + VENDOR_LIMIT_WINDOW_MS;
}
