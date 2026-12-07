// =============================================================
// lib/data/mention-entities.ts
// Server-only: one Sanity read for the rows behind the mention table, memoised per request. A failed
// or unconfigured read degrades to the fixed entries (SAOC on NOS, WOSA): copy still renders, the
// society and sponsor names stay plain text. Never throws into a page.
// =============================================================

import { cache } from 'react';

import { buildMentionEntities, type MentionRows } from '@/lib/mention-entities';
import type { MentionEntity } from '@/lib/mentions';
import type { Site } from '@/lib/site-hosts';
import { sanityFetch } from '@/sanity/lib/fetch';
import { mentionEntitiesQuery } from '@/sanity/queries';

export const getMentionEntities = cache(async (own: Site): Promise<MentionEntity[]> => {
  const rows = await sanityFetch<MentionRows>({
    query: mentionEntitiesQuery,
    tags: ['society', 'sponsor', 'showSponsor', 'sanity'],
  });
  return buildMentionEntities(own, rows);
});
