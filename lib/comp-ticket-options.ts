import { validDaysFor } from '@/lib/checkin-day-policy';
import type { CheckinContext } from '@/lib/checkin-context';

/** One ticket type an admin may comp, with the visit days the door would admit it on. */
export interface CompTicketOption {
  slug: string;
  title: string;
  /** Valid visit days (YYYY-MM-DD) for a day-selection type; null when the type has no day. */
  days: string[] | null;
}

/**
 * Builds the issuing control's choices from the active catalogue and the door's own context, so
 * the control offers exactly the days resolveCompChosenDay (and so the door) will accept.
 * Pure: no I/O.
 */
export function buildCompTicketOptions(
  titles: ReadonlyMap<string, string>,
  context: CheckinContext
): CompTicketOption[] {
  return [...titles.entries()].map(([slug, title]) => ({
    slug,
    title,
    days: context.daySelectionTypes.includes(slug)
      ? (validDaysFor(context.window, context.excludedDaysByType[slug] ?? []) ?? [])
      : null,
  }));
}
