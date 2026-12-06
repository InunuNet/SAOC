import { sastDay, validDaysFor } from '@/lib/checkin-day-policy';
import type { CheckinContext } from '@/lib/checkin-context';

/**
 * T-BUG 9 — the visit day a comp ticket must carry so the door can admit it.
 *
 * The door (decideDayAdmission) refuses a day-selection ticket (Day Pass and every type the
 * Sanity catalogue flags `requiresDaySelection`) that has no valid `chosenDay`. A comp is built
 * outside checkout, so it must be given the same day checkout would have validated: inside the
 * show window, not in the type's `excludedDays`, and not before today in SAST. A type with no day selection never carries one.
 * Pure: the show window and traits come from the caller's CheckinContext (the door's own view).
 */

const CHOSEN_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// Existing strings only: the first is this route's own body refusal, the other two are checkout's
// (app/api/tickets/checkout/route.ts), so a comp is refused in the same words as a purchase.
const INVALID_BODY_ERROR = 'Invalid request body.';
const OUTSIDE_SHOW_ERROR = 'The chosen day is outside the show dates.';
const EXCLUDED_DAY_ERROR = 'Day Pass is not available on this day.';
// Wording gap: no existing sentence covers a day that has already passed (checkout never sees one).
const PAST_DAY_ERROR = 'The chosen day has already passed.';

export type CompChosenDayResult =
  | { ok: true; chosenDay: string | null }
  | { ok: false; error: string };

export function resolveCompChosenDay(
  ticketType: string,
  chosenDay: unknown,
  context: CheckinContext,
  now: Date
): CompChosenDayResult {
  if (!context.daySelectionTypes.includes(ticketType)) {
    if (chosenDay === undefined || chosenDay === null || chosenDay === '') {
      return { ok: true, chosenDay: null };
    }
    return { ok: false, error: INVALID_BODY_ERROR };
  }
  if (typeof chosenDay !== 'string' || !CHOSEN_DAY_PATTERN.test(chosenDay)) {
    return { ok: false, error: 'A day selection is required for this ticket type.' };
  }
  const showDays = validDaysFor(context.window, []) ?? [];
  if (!showDays.includes(chosenDay)) return { ok: false, error: OUTSIDE_SHOW_ERROR };
  // A comp is for a visit still to come: today (SAST, the door's own clock) is the earliest day.
  if (chosenDay < sastDay(now)) return { ok: false, error: PAST_DAY_ERROR };
  const validDays = validDaysFor(context.window, context.excludedDaysByType[ticketType] ?? []) ?? [];
  if (!validDays.includes(chosenDay)) return { ok: false, error: EXCLUDED_DAY_ERROR };
  return { ok: true, chosenDay };
}
