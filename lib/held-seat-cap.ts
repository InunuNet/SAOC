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

const GMAIL_DOMAINS = ['gmail.com', 'googlemail.com'];
const FAILED_PRECONDITION_CODE = 9;

/**
 * Canonical mailbox for the email cap: trimmed, lowercased, `+tag` removed from the local part,
 * and for Gmail also dots removed, so `Alice.B+1@gmail.com` and `aliceb+2@gmail.com` share one key.
 * A string without a usable `local@domain` shape is returned trimmed and lowercased.
 */
export function normaliseHoldEmail(email: string): string {
  const lowered = email.trim().toLowerCase();
  const at = lowered.lastIndexOf('@');
  if (at < 1) return lowered;
  const domain = lowered.slice(at + 1);
  let local = lowered.slice(0, at);
  const plus = local.indexOf('+');
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL_DOMAINS.includes(domain)) local = local.replaceAll('.', '');
  return `${local}@${domain}`;
}

/** True for Firestore's FAILED_PRECONDITION, which a query raises when its index is missing. */
export function isMissingIndexError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === FAILED_PRECONDITION_CODE ||
    code === 'failed-precondition' ||
    (typeof message === 'string' && message.includes('FAILED_PRECONDITION'))
  );
}

export interface HeldSeatQueries {
  /** Count of active holds under the IP key; null when no address resolved. */
  ip: (() => Promise<{ size: number }>) | null;
  email: () => Promise<{ size: number }>;
}

/**
 * Runs the cap check. A missing index (FAILED_PRECONDITION) skips the cap for this checkout with
 * one PII-free warning, so a buyer is never refused or errored by an undeployed index; any other
 * error propagates. Returns true when the checkout would take either actor above the cap.
 */
export async function isOverHeldSeatCap(
  queries: HeldSeatQueries,
  requested: number,
  warn: (message: string) => void
): Promise<boolean> {
  try {
    const byIp = queries.ip ? (await queries.ip()).size : 0;
    const byEmail = (await queries.email()).size;
    return wouldExceedHeldSeatCap(byIp, requested) || wouldExceedHeldSeatCap(byEmail, requested);
  } catch (error) {
    if (!isMissingIndexError(error)) throw error;
    warn('[tickets/checkout] held-seat cap skipped: required Firestore index is missing');
    return false;
  }
}
