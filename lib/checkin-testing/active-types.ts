import { client } from '@/sanity/lib/client';
import { activeTicketTypesQuery } from '@/sanity/queries';
import type { TestTicketTypeInfo } from '@/lib/checkin-testing/test-tickets';

interface ActiveTicketTypeRow {
  name: string | null;
  slug: string | null;
  requiresDaySelection: boolean | null;
}

/** The active ticket types a door-test ticket may be issued for, keyed by slug. */
export async function loadActiveTestTicketTypes(): Promise<Map<string, TestTicketTypeInfo>> {
  if (!client) throw new Error('Sanity client unavailable');
  const rows = await client.fetch<ActiveTicketTypeRow[]>(activeTicketTypesQuery);
  const types = new Map<string, TestTicketTypeInfo>();
  for (const row of rows) {
    if (row.slug) {
      types.set(row.slug, {
        title: row.name ?? row.slug,
        requiresDaySelection: row.requiresDaySelection === true,
      });
    }
  }
  return types;
}
