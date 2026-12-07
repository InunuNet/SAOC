// =============================================================
// NOS — components/nos/ShowContactDetails.tsx
// Server Component. The show's address and email as the slots of the contact page's AsideCard:
// a subline (the place's name), a prose block (address, directions note, map link) and a facts row
// (email). The show's address is Lee-Ann's (Contact document, 24 Oct 2026); the telephone number
// was removed on 19 Nov 2026 and info@saoc.co.za added (Brad, meeting with Lee-Ann). Constants live
// in lib/show-contact.ts. ContactRoutingLinks is the "Looking for something else" group: labels and
// hrefs are read from the show nav by leaf id, never retyped (it replaces NosContactAside).
// =============================================================

import type { NavLeaf } from '@/components/chrome/nav-config';
import { NOS_NAV } from '@/components/nos-chrome/nos-nav';
import { AsideFacts, AsideGroup, AsideLinks, AsideProse, AsideSubline } from '@/components/ui/AsideCard';
import { SiteLink } from '@/components/ui/SiteLink';
import { nosPath } from '@/lib/nos-paths';
import { SHOW_ADDRESS_LINES, SHOW_CONTACT_EMAIL } from '@/lib/show-contact';
import type { ShowVenue } from '@/types';

const HEADING_EMAIL = 'Email';
const MAP_LINK_LABEL = 'Open in a map ↗';
const MAP_LINK_CLASS = 'inline-flex min-h-11 items-center';
const ROUTING_HEADING = 'Looking for something else';

// Order is the ruling's (CT-G1): FAQ, Plan your visit, What to expect.
const ROUTING_IDS: readonly string[] = ['faq', 'plan-your-visit', 'what-to-expect'];

// The venue lines as the shared VenueCard prints them, read from nationalShow.venue (Sanity). While
// the venue is missing the page falls back to Lee-Ann's two address lines (lib/show-contact.ts).
function venueLines(venue: ShowVenue): string[] {
  const cityLine = [venue.city, venue.postalCode].filter(Boolean).join(', ');
  return [...(venue.addressLines ?? []), cityLine, venue.province ?? ''].filter(Boolean);
}

/** Every leaf in the nav tree, depth first (a leaf is any {id, label, href} node). */
function collectLeaves(node: unknown, into: Map<string, NavLeaf>): void {
  if (!node || typeof node !== 'object') return;
  // Narrowing an arbitrary nav node to a string-keyed record; the typeof checks below guard every read.
  const record = node as Record<string, unknown>;
  if (
    typeof record.id === 'string' &&
    typeof record.label === 'string' &&
    typeof record.href === 'string' &&
    !into.has(record.id)
  ) {
    into.set(record.id, { id: record.id, label: record.label, href: record.href });
  }
  for (const value of Object.values(record)) collectLeaves(value, into);
}

const ROUTING_LINKS = (() => {
  const leaves = new Map<string, NavLeaf>();
  collectLeaves(NOS_NAV, leaves);
  return ROUTING_IDS.map((id) => {
    const leaf = leaves.get(id);
    if (!leaf) throw new Error(`ShowContactDetails: the show nav has no leaf "${id}"`);
    return { label: leaf.label, href: nosPath(leaf.href) };
  });
})();

export function ShowContactDetails({ venue }: { venue?: ShowVenue | null }) {
  const name = venue?.name ?? SHOW_ADDRESS_LINES[0];
  const lines = venue?.name ? venueLines(venue) : SHOW_ADDRESS_LINES.slice(1);
  return (
    <>
      <AsideSubline>{name}</AsideSubline>
      <AsideProse>
        <address data-show-contact-details="" className="not-italic">
          {lines.map((line) => (
            <span key={line} className="block">
              {line}
            </span>
          ))}
        </address>
        {venue?.directionsNote ? <p>{venue.directionsNote}</p> : null}
        {venue?.mapsUrl ? (
          <p>
            <SiteLink own="nos" href={venue.mapsUrl} className={MAP_LINK_CLASS}>
              {MAP_LINK_LABEL}
            </SiteLink>
          </p>
        ) : null}
      </AsideProse>
      <AsideFacts
        rows={[
          {
            label: HEADING_EMAIL,
            value: <a href={`mailto:${SHOW_CONTACT_EMAIL}`}>{SHOW_CONTACT_EMAIL}</a>,
          },
        ]}
      />
    </>
  );
}

export function ContactRoutingLinks() {
  return (
    <AsideGroup heading={ROUTING_HEADING}>
      <AsideLinks items={ROUTING_LINKS} />
    </AsideGroup>
  );
}
