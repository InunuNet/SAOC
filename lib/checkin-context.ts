import { client } from '@/sanity/lib/client';
import { ticketTypeScheduleTraitsQuery } from '@/sanity/queries';
import { ALWAYS_DAY_SELECTION_TYPES } from '@/lib/checkin-day-policy';
import { resolveShowWindowLookupStrict, type ShowWindowCache } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

export interface CheckinContext {
  window: { startDate: Date; endDate: Date } | null;
  daySelectionTypes: string[];
  /** Per ticket type slug, the Sanity `excludedDays`; only types whose field is an array. */
  excludedDaysByType: Record<string, string[]>;
  /** Per ticket type slug, the public catalogue title (no personal data); shown at the door. */
  titleByType?: Record<string, string>;
}

type TicketTraits = Array<{
  slug?: string | null;
  name?: unknown;
  requiresDaySelection?: unknown;
  excludedDays?: unknown;
}>;

async function fetchTraits(): Promise<TicketTraits> {
  if (!client) throw new Error('Sanity client unavailable');
  return client.fetch<TicketTraits>(ticketTypeScheduleTraitsQuery);
}

export async function getCheckinContext(
  now: Date,
  deps?: { cache?: ShowWindowCache; fetchTraits?: () => Promise<TicketTraits> }
): Promise<CheckinContext> {
  // Strict: a failed show-window read throws (the door's infra-error path) rather than
  // reaching decideDayAdmission as a null window and refusing a valid ticket.
  const lookup = await resolveShowWindowLookupStrict(NATIONAL_SHOW_ID, now, { cache: deps?.cache });
  const traits = await (deps?.fetchTraits ?? fetchTraits)();
  const required = new Set(ALWAYS_DAY_SELECTION_TYPES);
  const excludedDaysByType: Record<string, string[]> = {};
  const titleByType: Record<string, string> = {};
  for (const trait of traits) {
    if (trait.slug && typeof trait.name === 'string' && trait.name !== '') titleByType[trait.slug] = trait.name;
    if (trait.requiresDaySelection === true && trait.slug) required.add(trait.slug);
    if (trait.slug && Array.isArray(trait.excludedDays)) {
      excludedDaysByType[trait.slug] = trait.excludedDays.filter(
        (entry): entry is string => typeof entry === 'string'
      );
    }
  }
  return { window: lookup(NATIONAL_SHOW_ID), daySelectionTypes: [...required], excludedDaysByType, titleByType };
}
