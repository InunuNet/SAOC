import { createHmac } from 'node:crypto';

import { HELD_SEAT_CAP_PER_ACTOR } from './tickets-constants';

/** Firestore field names written on each reserved position and queried by the cap check. */
export const HOLD_IP_FIELD = 'holdIpHash';
export const HOLD_EMAIL_FIELD = 'holdBuyerEmail';

/**
 * Keyed hash of the checkout limiter's IP key, so no raw address is persisted. HMAC rather than a
 * bare hash: the IPv4 space is small enough to reverse an unkeyed digest by enumeration.
 * Returns null when the request carried no resolvable address (nothing to cap on).
 */
export function hashHoldIpKey(secret: string, ipKey: string | null): string | null {
  if (!ipKey) return null;
  return createHmac('sha256', secret).update(`held-seat-ip:${ipKey}`).digest('hex');
}

/** Number of held positions whose hold has not yet expired at `nowMs`. */
export function countActiveHeldSeats(
  holds: readonly { expiresAt: { toMillis(): number } | null | undefined }[],
  nowMs: number
): number {
  return holds.filter((hold) => hold.expiresAt != null && hold.expiresAt.toMillis() > nowMs).length;
}

/** True when taking `requested` more seats would put the actor above the cap. */
export function wouldExceedHeldSeatCap(activeHeld: number, requested: number): boolean {
  return activeHeld + requested > HELD_SEAT_CAP_PER_ACTOR;
}
