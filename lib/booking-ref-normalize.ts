/**
 * Pure booking-reference helpers (no node: imports), shared by the server and, later, the phone.
 * A door-test reference (`TEST-2027-`) lives in its own namespace: a bare 12-character segment is
 * always a real `SAOC-2027-` reference, and a TEST reference is recognised only by its full
 * prefix. See offline-door-checkin spec T3 and goldens/interfaces.md.
 */

/** Human-recognisable on a bank statement and in the PayFast merchant dashboard. */
export const BOOKING_REF_PREFIX = 'SAOC-2027-';

/** Door-test tickets only: never a real ticket, never reachable by a real lookup. */
export const TEST_BOOKING_REF_PREFIX = 'TEST-2027-';

/** 12 chars x 5 bits = ~60 bits of entropy. */
export const RANDOM_SEGMENT_LENGTH = 12;

/** Crockford base32 minus I, L, O and U, written as a character class. */
const CROCKFORD_SEGMENT = '[0-9A-HJKMNP-TV-Z]';
const TEST_REF_PATTERN = new RegExp(
  `^${TEST_BOOKING_REF_PREFIX}${CROCKFORD_SEGMENT}{${RANDOM_SEGMENT_LENGTH}}$`,
);

const MISREAD_CHARACTERS: Record<string, string> = { O: '0', I: '1', L: '1' };

function mapMisreads(segment: string): string {
  return segment.replace(/[OIL]/g, (letter) => MISREAD_CHARACTERS[letter] ?? letter);
}

/** True only for a complete, well-formed door-test reference (already upper-cased). */
export function isTestBookingRef(ref: string): boolean {
  return TEST_REF_PATTERN.test(ref);
}

/**
 * Door manual entry: upper-cases, maps the letters the alphabet excludes (O to 0, I and L to
 * 1) in the random segment only, and accepts the segment without `BOOKING_REF_PREFIX`.
 * A typed `TEST-2027-` prefix is kept (the door-test namespace). Anything that is not a
 * 12-character segment is returned trimmed and upper-cased, so a wrong code still reports
 * "not found" rather than being rewritten into another reference.
 */
export function normalizeManualBookingRef(input: string): string {
  const upper = input.trim().toUpperCase();
  if (upper.startsWith(TEST_BOOKING_REF_PREFIX)) {
    return `${TEST_BOOKING_REF_PREFIX}${mapMisreads(upper.slice(TEST_BOOKING_REF_PREFIX.length))}`;
  }
  const hasPrefix = upper.startsWith(BOOKING_REF_PREFIX);
  const tail = hasPrefix ? upper.slice(BOOKING_REF_PREFIX.length) : upper;
  const mapped = mapMisreads(tail);
  if (hasPrefix || mapped.length === RANDOM_SEGMENT_LENGTH) return `${BOOKING_REF_PREFIX}${mapped}`;
  return upper;
}

/**
 * The scan router's single decision: the normalised test reference when the scanned or typed value
 * is a door-test reference after the same normalisation the real lookup applies, else null (the
 * real path). The two paths are mutually exclusive because both use `normalizeManualBookingRef`.
 */
export function testScanReference(input: string): string | null {
  const normalized = normalizeManualBookingRef(input);
  return isTestBookingRef(normalized) ? normalized : null;
}
