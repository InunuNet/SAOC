import {
  logAuditWriteFailure,
  recordCheckinAttempt,
  type AppendOnlyCheckinAttemptsStore,
} from './checkin-audit';
import { rateLimitKeyOrUnknown } from './client-ip';
import { consumeRateLimit } from './newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest, type AttemptStore } from './newsletter-rate-store';

/**
 * Audit of a refused (no session, or no capability) POST /api/admin/checkin.
 *
 * The route is reachable by anyone, so writing a checkinAttempts document per request would let
 * a loop grow Firestore writes without bound. Attempts under the per-IP limit are still audited
 * exactly as before; over the limit the write is skipped and the caller answers with the same
 * refusal it always did. Same per-instance in-memory limiter as the other public routes (see
 * lib/public-form-rate-limit.ts for the known limit of that).
 */
export const CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS = 10;
export const CHECKIN_UNAUTH_AUDIT_WINDOW_MS = 600_000;

export const CHECKIN_UNAUTH_AUDIT_GLOBAL_MAX_ATTEMPTS = 40;
const CHECKIN_UNAUTH_AUDIT_GLOBAL_KEY = 'checkin-not-authorized:global';
// Sized above the global cap: the store keeps at most this many attempts per key.
const defaultAttempts = createAttemptStore(
  CHECKIN_UNAUTH_AUDIT_WINDOW_MS,
  undefined,
  CHECKIN_UNAUTH_AUDIT_GLOBAL_MAX_ATTEMPTS * 2,
);

export interface AuditNotAuthorizedInput {
  headers: { get(name: string): string | null };
  store: AppendOnlyCheckinAttemptsStore;
  error: string;
  now?: Date;
  attempts?: AttemptStore;
}

/** Audits one not-authorized attempt unless this IP is over the limit. Returns whether a write
 *  was attempted. Never throws. */
export async function auditNotAuthorizedAttempt(input: AuditNotAuthorizedInput): Promise<boolean> {
  const now = input.now ?? new Date();
  const ip = rateLimitKeyOrUnknown(input.headers, 'checkin-not-authorized');
  const limit = consumeRateLimit(
    { now, ...scopeAttemptsToRequest(input.attempts ?? defaultAttempts) },
    `checkin-not-authorized:${ip}`,
    CHECKIN_UNAUTH_AUDIT_MAX_ATTEMPTS,
    CHECKIN_UNAUTH_AUDIT_WINDOW_MS,
  );
  if (!limit.allowed) return false;
  // Process-wide cap, so rotating addresses (an IPv6 /56 holder has 256 /64 buckets) cannot
  // grow writes without bound on one instance.
  const globalLimit = consumeRateLimit(
    { now, ...scopeAttemptsToRequest(input.attempts ?? defaultAttempts) },
    CHECKIN_UNAUTH_AUDIT_GLOBAL_KEY,
    CHECKIN_UNAUTH_AUDIT_GLOBAL_MAX_ATTEMPTS,
    CHECKIN_UNAUTH_AUDIT_WINDOW_MS,
  );
  if (!globalLimit.allowed) return false;

  const bookingRef = null;
  const showId = null;
  const outcome = 'not-authorized';
  const result = await recordCheckinAttempt(input.store, {
    bookingRef, showId, orderId: null, outcome, refusalReason: input.error,
    scannedByUid: null, now,
  });
  if (!result.recorded) logAuditWriteFailure({ bookingRef, showId, outcome, error: result.error });
  return true;
}
