import { randomBytes } from 'node:crypto';

import { BOOKING_REF_PREFIX, RANDOM_SEGMENT_LENGTH } from './booking-ref-normalize';

// Moved to ./booking-ref-normalize (pure, no node:crypto); re-exported so callers are unchanged.
export { BOOKING_REF_PREFIX, normalizeManualBookingRef } from './booking-ref-normalize';

/**
 * Crockford base32 — no I, L, O or U, so a reference survives being read aloud or
 * hand-copied at a door without ambiguity.
 * See contracts/golden/ticketing-hardening/booking-ref-format.golden.txt.
 */
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The booking reference is simultaneously the door code and the PayFast
 * `m_payment_id`, so it must not be enumerable. The previous form was
 * `SAOC-2027-` + 6 digits: a 1,000,000-value space that can be walked, and small
 * enough to collide by birthday paradox after a few hundred sales.
 *
 * The 5-bit mask is exact for a 32-symbol alphabet, so the length guard in the loop is
 * unreachable today — 32 divides 256 and every masked byte lands inside the alphabet. It
 * is retained on purpose: shorten the alphabet and the guard becomes live rejection
 * sampling, where `byte % length` would silently bias the distribution instead.
 */
export function generateBookingRef(): string {
  let segment = '';
  while (segment.length < RANDOM_SEGMENT_LENGTH) {
    const bytes = randomBytes(RANDOM_SEGMENT_LENGTH);
    for (const byte of bytes) {
      if (segment.length === RANDOM_SEGMENT_LENGTH) break;
      const index = byte & 0x1f;
      if (index < CROCKFORD_ALPHABET.length) segment += CROCKFORD_ALPHABET[index];
    }
  }
  return `${BOOKING_REF_PREFIX}${segment}`;
}

/** A `ref` search param is only usable when it is a single string; an array or absence is ''. */
export function normalizeBookingRefParam(ref: string | string[] | undefined): string {
  return typeof ref === 'string' ? ref.trim() : '';
}

/** Longest reference either generator produces is 22 characters; 64 leaves room and stops abuse. */
const MAX_REF_LENGTH = 64;
const REF_SHAPE = /^[A-Za-z0-9_-]+$/;

/**
 * A reference worth looking up: short and made of letters, digits, hyphen and underscore. Anything
 * else cannot exist, so lookups answer "not found" without reaching Firestore, which rejects
 * very long query values with an error.
 */
export function isLookupableRef(ref: string): boolean {
  return ref.length <= MAX_REF_LENGTH && REF_SHAPE.test(ref);
}
