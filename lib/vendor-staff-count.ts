// One number: how many staff the vendor will bring to the show. Brad, 11 Dec 2026: one number,
// 1 to 10, not one count per day. Shared by the form, the server validator and the draft restore.
// Relative imports only: the check scripts load this module outside Next.js alias resolution.

export const STAFF_COUNT_MIN = 1;
export const STAFF_COUNT_MAX = 10;

/** The five per-day keys the earlier form used. They stay readable on old records and drafts. */
export const LEGACY_STAFF_DAY_KEYS = [
  'staffCountSetupDay',
  'staffCountDay1',
  'staffCountDay2',
  'staffCountDay3',
  'staffCountBreakdownDay',
] as const;

export const STAFF_COUNT_ERROR = `staffCount must be a whole number from ${STAFF_COUNT_MIN} to ${STAFF_COUNT_MAX}`;
export const STAFF_COUNT_REQUIRED_ERROR = `staffCount is required and must be a whole number from ${STAFF_COUNT_MIN} to ${STAFF_COUNT_MAX}`;

const WHOLE_NUMBER = /^\d{1,9}$/;

/** True for a whole number from 1 to 10 typed as text. */
export function isStaffCountText(value: string): boolean {
  const text = value.trim();
  if (!WHOLE_NUMBER.test(text)) return false;
  const count = Number(text);
  return count >= STAFF_COUNT_MIN && count <= STAFF_COUNT_MAX;
}

/** True for a whole number from 1 to 10. */
export function isStaffCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= STAFF_COUNT_MIN &&
    value <= STAFF_COUNT_MAX
  );
}

/**
 * The highest of the old per-day counts, as text, or '' when none was a usable number. An old
 * draft that held per-day counts comes back as one staff number: the biggest day.
 */
export function highestLegacyStaffCount(stored: Record<string, unknown>): string {
  let highest = 0;
  for (const key of LEGACY_STAFF_DAY_KEYS) {
    const raw = stored[key];
    const count = typeof raw === 'string' ? Number(raw.trim()) : Number.NaN;
    if (raw !== '' && Number.isSafeInteger(count) && count > highest) highest = count;
  }
  return highest === 0 ? '' : String(Math.min(highest, STAFF_COUNT_MAX));
}

export const STAFF_COUNT_SENTENCE = `Enter how many staff you will bring, from ${STAFF_COUNT_MIN} to ${STAFF_COUNT_MAX}.`;
