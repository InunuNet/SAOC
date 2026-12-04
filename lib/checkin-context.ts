import { client } from '@/sanity/lib/client';
import { ticketTypeScheduleTraitsQuery } from '@/sanity/queries';
import { resolveShowWindowLookupStrict, type ShowWindowCache } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

export interface CheckinContext {
  window: { startDate: Date; endDate: Date } | null;
  daySelectionTypes: string[];
}

type TicketTraits = Array<{ slug?: string | null; requiresDaySelection?: unknown }>;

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
  const required = new Set(['day-visitor', 'early-bird']);
  for (const trait of traits) {
    if (trait.requiresDaySelection === true && trait.slug) required.add(trait.slug);
  }
  return { window: lookup(NATIONAL_SHOW_ID), daySelectionTypes: [...required] };
}
