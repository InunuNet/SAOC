// Pure booking-reference normalisation. No node:crypto, so the door phone bundle can import it
// (see check-client-graph.mjs). Generation stays in ./booking-ref.

/** Human-recognisable on a bank statement and in the PayFast merchant dashboard. */
export const BOOKING_REF_PREFIX = 'SAOC-2027-';

/** 12 chars x 5 bits = ~60 bits of entropy. */
export const RANDOM_SEGMENT_LENGTH = 12;

const MISREAD_CHARACTERS: Record<string, string> = { O: '0', I: '1', L: '1' };

/**
 * Door manual entry: upper-cases, maps the letters the alphabet excludes (O to 0, I and L to
 * 1) in the random segment only, and accepts the segment without `BOOKING_REF_PREFIX`.
 * Anything that is not a 12-character segment is returned trimmed and upper-cased, so a
 * wrong code still reports "not found" rather than being rewritten into another reference.
 */
export function normalizeManualBookingRef(input: string): string {
  const upper = input.trim().toUpperCase();
  const hasPrefix = upper.startsWith(BOOKING_REF_PREFIX);
  const tail = hasPrefix ? upper.slice(BOOKING_REF_PREFIX.length) : upper;
  const mapped = tail.replace(/[OIL]/g, (letter) => MISREAD_CHARACTERS[letter] ?? letter);
  if (hasPrefix || mapped.length === RANDOM_SEGMENT_LENGTH) return `${BOOKING_REF_PREFIX}${mapped}`;
  return upper;
}
