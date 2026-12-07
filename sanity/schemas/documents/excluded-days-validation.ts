const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_SHOW_DAYS = 31;

export const SHOW_QUERY_API_VERSION = '2025-01-01';
export const ACTIVE_SHOW_WINDOW_QUERY =
  '*[_type == "show" && active == true][0]{ startDate, endDate }';

/** True for a YYYY-MM-DD string that is a real calendar date (rejects 2027-02-31). */
export function isRealIsoDay(entry: unknown): entry is string {
  if (typeof entry !== 'string' || !ISO_DAY_PATTERN.test(entry)) return false;
  const parsed = new Date(`${entry}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === entry;
}

/** Show days (SAST, inclusive) as computeShowDays in lib/show-window-lookup.ts derives them. */
export function showDayRange(start: unknown, end: unknown): string[] | null {
  const startMs = typeof start === 'string' ? Date.parse(start) : NaN;
  const endMs = typeof end === 'string' ? Date.parse(end) : NaN;
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return null;
  const toDay = (ms: number): string => new Date(ms + SAST_OFFSET_MS).toISOString().slice(0, 10);
  const first = Date.parse(toDay(startMs));
  const last = Date.parse(toDay(endMs));
  // A reversed or absurdly long window is a malformed show document: no usable day list.
  if (last < first || (last - first) / MS_PER_DAY >= MAX_SHOW_DAYS) return null;
  const days: string[] = [];
  for (let cursor = first; cursor <= last; cursor += MS_PER_DAY) {
    days.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return days;
}

/**
 * Door plan F1: the door ignores an excludedDays entry that is not a show day, which would
 * silently widen the days a ticket is valid on, so an editor may only save real YYYY-MM-DD
 * show days. The format check never touches the network. The show-day membership check is
 * best effort: an unreadable show window (throw, missing, malformed) fails open, because
 * scripts/ops/door-day-readiness.mts is the blocking guard.
 * WORDING GAP (spec F1 W3): the two messages are placeholders pending owner copy.
 */
export async function validateExcludedDays(
  value: unknown,
  readShowDays: () => Promise<string[] | null>
): Promise<true | string> {
  if (!Array.isArray(value) || value.length === 0) return true;
  const malformed = value.find((entry) => !isRealIsoDay(entry));
  if (malformed !== undefined) return `"${String(malformed)}" is not a YYYY-MM-DD date`;
  let days: string[] | null = null;
  try {
    days = await readShowDays();
  } catch {
    return true;
  }
  if (!days || days.length === 0) return true;
  const outside = value.find((entry) => !days.includes(entry as string));
  return outside === undefined ? true : `"${String(outside)}" is not a show day`;
}
