import { createHmac } from 'node:crypto';

import { HELD_SEAT_CAP_PER_ACTOR } from './tickets-constants';

/** Firestore field names written on each reserved position and queried by the cap check. */
export const HOLD_IP_FIELD = 'holdIpHash';
export const HOLD_EMAIL_FIELD = 'holdBuyerEmailHash';

/**
 * Keyed hash of the checkout limiter's IP key, so no raw address is persisted. HMAC rather than a
 * bare hash: the IPv4 space is small enough to reverse an unkeyed digest by enumeration.
 * Returns null when the request carried no resolvable address (nothing to cap on).
 */
export function hashHoldIpKey(secret: string, ipKey: string | null): string | null {
  if (!ipKey) return null;
  return createHmac('sha256', secret).update(`held-seat-ip:${ipKey}`).digest('hex');
}

/** Keyed hash of the normalised buyer email, so a position never stores another person's address. */
export function hashHoldBuyerEmail(secret: string, normalisedEmail: string): string {
  return createHmac('sha256', secret).update(`held-seat-email:${normalisedEmail}`).digest('hex');
}

/** True when taking `requested` more seats would put the actor above the cap. */
export function wouldExceedHeldSeatCap(activeHeld: number, requested: number): boolean {
  return activeHeld + requested > HELD_SEAT_CAP_PER_ACTOR;
}
