import { client } from '@/sanity/lib/client';
import { ticketTypeScheduleTraitsQuery } from '@/sanity/queries';
import { resolveShowWindowLookupStrict, type ShowWindowCache } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

export interface CheckinContext {
  window: { startDate: Date; endDate: Date } | null;
  daySelectionTypes: string[];
  /** Per ticket type slug, the Sanity `excludedDays`; only types whose field is an array. */
  excludedDaysByType: Record<string, string[]>;
}

type TicketTraits = Array<{
  slug?: string | null;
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
  // Keep in step with ALWAYS_DAY_SELECTION_TYPES in lib/checkin-day-policy.ts (the readiness
  // report reads that copy); this module may not import the policy (compatibility.test.mjs
  // allowlists its dependencies).
  const required = new Set(['day-visitor', 'early-bird']);
  const excludedDaysByType: Record<string, string[]> = {};
  for (const trait of traits) {
    if (trait.requiresDaySelection === true && trait.slug) required.add(trait.slug);
    if (trait.slug && Array.isArray(trait.excludedDays)) {
      excludedDaysByType[trait.slug] = trait.excludedDays.filter(
        (entry): entry is string => typeof entry === 'string'
      );
    }
  }
  return { window: lookup(NATIONAL_SHOW_ID), daySelectionTypes: [...required], excludedDaysByType };
}
