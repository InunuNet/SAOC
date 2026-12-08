/**
 * REFERENCE (spec stand-link-sec22, D2). Main's lib/stand-order-standing.ts plus the in-flight
 * attempt window. The dev ports the additions into the real file; the existing outcomes, their
 * order and their meaning are unchanged.
 *
 * live-beta-split F4 -- the ONE decision a stand-payment initiate makes about the stand order
 * that already exists (or does not) for the vendor submission.
 *
 *   mode live     : stamp live -> own;  stamp beta -> absent; stamp unknown -> not-yours
 *   mode sandbox  : stamp beta -> own;  stamp live -> not-yours; stamp unknown -> not-yours
 *
 * Own order, in this order: paid -> own-paid; pending with an active gateway-Pending hold ->
 * own-pending-hold; pending and created less than STAND_ATTEMPT_IN_FLIGHT_MINUTES ago ->
 * own-attempt-in-flight (SEC-22); anything else -> own-replaceable.
 */
import { envOfPaymentRecord, type GatewayMode } from '@/lib/deploy-env';
import { isPendingPaymentHoldActive } from '@/lib/payments/pending-hold';

export type StandOrderOutcome =
  | 'none'
  | 'absent'
  | 'own-paid'
  | 'own-pending-hold'
  | 'own-attempt-in-flight'
  | 'own-replaceable'
  | 'not-yours';

/** SEC-22: how long a fresh, unreported payment attempt blocks a re-initiate. Same budget as the
 *  ticket reservation hold (RESERVATION_TTL_MINUTES, lib/tickets-constants.ts), which is the
 *  repo's measured gateway round trip with margin; SAOC ruling N1 of 2026-10-29. */
export const STAND_ATTEMPT_IN_FLIGHT_MINUTES = 30;

const MS_PER_MINUTE = 60_000;
/** Same tolerance as lib/payments/pending-hold.ts: a createdAt further in the future than this is
 *  not a real recording, so it never blocks. */
const MAX_CLOCK_SKEW_MS = 5 * MS_PER_MINUTE;

export interface StoredStandOrder {
  status?: unknown;
  gatewayPending?: unknown;
  issuedInTestMode?: unknown;
  createdAt?: unknown;
}

function millisOf(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const toMillis = (value as { toMillis?: unknown }).toMillis;
  if (typeof toMillis !== 'function') return null;
  const millis: unknown = toMillis.call(value);
  return typeof millis === 'number' && Number.isFinite(millis) ? millis : null;
}

/**
 * True iff the order is 'pending' and its createdAt (a Firestore Timestamp) lies in
 * [now - 5 min skew ... now + 30 min). Missing, unreadable or far-future createdAt is false: a bad
 * document must never lock a vendor out. Status other than exactly 'pending' is false.
 */
export function isStandAttemptInFlight(order: StoredStandOrder | undefined, now: Date): boolean {
  if (!order || order.status !== 'pending') return false;
  const createdMillis = millisOf(order.createdAt);
  if (createdMillis === null) return false;
  const elapsedMs = now.getTime() - createdMillis;
  return elapsedMs >= -MAX_CLOCK_SKEW_MS && elapsedMs < STAND_ATTEMPT_IN_FLIGHT_MINUTES * MS_PER_MINUTE;
}

export function decideStandOrderOutcome(
  mode: GatewayMode,
  order: StoredStandOrder | undefined,
  now: Date,
): StandOrderOutcome {
  if (!order) return 'none';
  const recordEnv = envOfPaymentRecord(order.issuedInTestMode);
  if (recordEnv === 'unknown') return 'not-yours';
  if (mode === 'live') {
    if (recordEnv === 'beta') return 'absent';
  } else if (recordEnv === 'live') {
    return 'not-yours';
  }
  if (order.status === 'paid') return 'own-paid';
  if (order.status === 'pending' && isPendingPaymentHoldActive(order.gatewayPending, now)) {
    return 'own-pending-hold';
  }
  if (isStandAttemptInFlight(order, now)) return 'own-attempt-in-flight';
  return 'own-replaceable';
}
