// =============================================================
// lib/mention-entities.ts
// Builds the mention table for one site from the rows the server already reads from Sanity
// (societies, the SAOC `sponsor` partners and the show's `showSponsor` list) plus the two fixed
// entries: SAOC itself (NOS site only, the 19 Nov precedent) and WOSA, the partner with no Sanity
// row of its own (components/home/PartnersSection.tsx STATIC_PARTNERS, components/chrome/footer-data.ts
// FOOTER_WOSA). Pure: no fetch, no env. Relative .ts imports so a node check can load it.
// =============================================================

import { crossSiteHref, type SiteId } from './deploy-env.ts';
import type { MentionEntity, MentionKind } from './mentions.ts';

export const WOSA_HREF = 'https://wildorchids.co.za';

export const SAOC_MENTION_ID = 'saoc';
export const WOSA_MENTION_ID = 'wosa';

const SAOC_NAMES = ['South African Orchid Council (SAOC)', 'South African Orchid Council', 'SAOC'];
const WOSA_NAMES = [
  'Wild Orchids of Southern Africa (WOSA)',
  'Wild Orchids Southern Africa (WOSA)',
  'Wild Orchids of Southern Africa',
  'Wild Orchids Southern Africa',
  'WOSA',
];

const MIN_NAME_LENGTH = 3;

export interface SocietyMentionRow {
  _id?: string | null;
  name: string | null;
  slug: string | null;
  website: string | null;
  facebookUrl: string | null;
  listed?: boolean | null;
}

export interface SponsorMentionRow {
  _id: string;
  name: string | null;
  website: string | null;
  active?: boolean | null;
}

export interface MentionRows {
  societies?: readonly SocietyMentionRow[] | null;
  sponsors?: readonly SponsorMentionRow[] | null;
  showSponsors?: readonly SponsorMentionRow[] | null;
}

/** The mention id of a society, keyed by its slug: pass it as `selfId` on that society's own page. */
export function societyMentionId(slug: string): string {
  return `society:${slug}`;
}

/** The value as an absolute http(s) URL, or null for anything else (relative, mailto:, javascript:). */
export function webHref(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' || url.protocol === 'http:' ? trimmed : null;
  } catch {
    return null;
  }
}

function cleanName(name: string | null | undefined): string | null {
  const trimmed = name?.replace(/[\s ]+/g, ' ').trim();
  return trimmed && trimmed.length >= MIN_NAME_LENGTH ? trimmed : null;
}

function sponsorEntities(rows: readonly SponsorMentionRow[] | null | undefined, prefix: string): MentionEntity[] {
  const out: MentionEntity[] = [];
  for (const row of rows ?? []) {
    if (row.active === false) continue;
    const name = cleanName(row.name);
    const href = webHref(row.website);
    if (!name || !href) continue;
    out.push({ id: `${prefix}:${row._id}`, kind: 'sponsor', names: [name], href });
  }
  return out;
}

const KIND_ORDER: readonly MentionKind[] = ['saoc', 'partner', 'society', 'sponsor'];

/**
 * The mention table for the `own` site. A name claimed twice keeps its first owner, in the order
 * SAOC, partner, society, sponsor; for sponsors the own site's list comes first.
 */
export function buildMentionEntities(own: SiteId, rows: MentionRows | null | undefined): MentionEntity[] {
  const candidates: MentionEntity[] = [];
  if (own === 'nos') {
    candidates.push({ id: SAOC_MENTION_ID, kind: 'saoc', names: SAOC_NAMES, href: crossSiteHref('saoc', '/') });
  }
  candidates.push({ id: WOSA_MENTION_ID, kind: 'partner', names: WOSA_NAMES, href: WOSA_HREF });

  for (const row of rows?.societies ?? []) {
    if (row.listed === false) continue;
    const name = cleanName(row.name);
    const href = webHref(row.website) ?? webHref(row.facebookUrl);
    const key = row.slug?.trim() || row._id?.trim();
    if (!name || !href || !key) continue;
    candidates.push({ id: societyMentionId(key), kind: 'society', names: [name], href });
  }

  const showList = sponsorEntities(rows?.showSponsors, 'showSponsor');
  const saocList = sponsorEntities(rows?.sponsors, 'sponsor');
  candidates.push(...(own === 'nos' ? [...showList, ...saocList] : [...saocList, ...showList]));

  const ordered = [...candidates].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const claimed = new Set<string>();
  const out: MentionEntity[] = [];
  for (const entity of ordered) {
    const names = entity.names.filter((name) => !claimed.has(name.toLowerCase()));
    if (names.length === 0) continue;
    names.forEach((name) => claimed.add(name.toLowerCase()));
    out.push({ ...entity, names });
  }
  return out;
}
