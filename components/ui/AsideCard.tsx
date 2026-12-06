// =============================================================
// SAOC + NOS — components/ui/AsideCard.tsx
// Server Component — the one floating sidebar card for both sites (mission post-golive-fixes-dec5,
// F11). Every card is an <aside> named by its first-child h2, with content slots (subline, prose,
// links, list, facts, group, ticket) and an optional full-width CTA as the last child. Surface,
// sticky rule and row scale live in app/globals.css (`.aside-card`); NOS restates brand values in
// nos-structure.css. See docs/aside-card.md.
// =============================================================

import Link from 'next/link';
import type { ReactNode } from 'react';

import { Button } from '@/components/nos/Button';
import { AsideCardRoot } from '@/components/ui/AsideCardRoot';
import type { Site } from '@/lib/site-hosts';

/** The heading of the index card DocumentLayout renders for long documents (reused site label). */
export const ASIDE_INDEX_HEADING = 'On this page';

const SLUG_SEPARATOR_RUN = /[^a-z0-9]+/g;
const SLUG_EDGE_HYPHENS = /^-+|-+$/g;

type DataAttrs = { [dataAttr: `data-${string}`]: string | undefined };

export interface AsideCardProps extends DataAttrs {
  /** Required. The card's one h2. Plain text, never empty. */
  heading: string;
  /** h2 id; default `aside-${slug(heading)}`. */
  headingId?: string;
  /** Extra id appended to aria-labelledby, for two same-heading cards on one page. */
  labelSuffixId?: string;
  /** 'index' only when DocumentLayout renders the h2 index; everything else is 'content'. */
  kind?: 'content' | 'index';
  /** Placement only (grid-area etc.). Never surface or type. */
  className?: string;
  children: ReactNode;
}

function headingSlug(heading: string): string {
  return heading.toLowerCase().replace(SLUG_SEPARATOR_RUN, '-').replace(SLUG_EDGE_HYPHENS, '');
}

export function AsideCard({
  heading,
  headingId,
  labelSuffixId,
  kind = 'content',
  className,
  children,
  ...dataAttrs
}: AsideCardProps) {
  if (!heading.trim()) throw new Error('AsideCard: heading is required and must not be empty');
  const titleId = headingId ?? `aside-${headingSlug(heading)}`;
  return (
    <AsideCardRoot
      kind={kind}
      className={className ? `aside-card ${className}` : 'aside-card'}
      aria-labelledby={labelSuffixId ? `${titleId} ${labelSuffixId}` : titleId}
      {...dataAttrs}
    >
      <h2 id={titleId} className="aside-card-title">
        {heading}
      </h2>
      {children}
    </AsideCardRoot>
  );
}

export function AsideSubline({ children }: { children: ReactNode }) {
  return (
    <p className="aside-card-subline" data-aside-slot="subline">
      {children}
    </p>
  );
}

export function AsideProse({ children }: { children: ReactNode }) {
  return (
    <div className="aside-card-prose" data-aside-slot="prose">
      {children}
    </div>
  );
}

export interface AsideLinkItem {
  label: string;
  href: string;
}

function isInternalHref(href: string): boolean {
  return href.startsWith('/') && !href.startsWith('//');
}

export function AsideLinks({ items, ...dataAttrs }: { items: readonly AsideLinkItem[] } & DataAttrs) {
  return (
    <ul className="aside-card-links" data-aside-slot="links" {...dataAttrs}>
      {items.map((item) => (
        <li key={`${item.href}|${item.label}`}>
          {isInternalHref(item.href) ? (
            <Link href={item.href}>{item.label}</Link>
          ) : (
            <a href={item.href}>{item.label}</a>
          )}
        </li>
      ))}
    </ul>
  );
}

export function AsideList({ items, ...dataAttrs }: { items: readonly string[] } & DataAttrs) {
  return (
    <ul className="aside-card-list" data-aside-slot="list" {...dataAttrs}>
      {items.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  );
}

export interface AsideFactRow {
  label: ReactNode;
  value: ReactNode;
  /** Written as `data-ticket-id` (the what-to-expect admission hook). */
  id?: string;
}

export function AsideFacts({ rows, ...dataAttrs }: { rows: readonly AsideFactRow[] } & DataAttrs) {
  return (
    <dl className="aside-card-facts" data-aside-slot="facts" {...dataAttrs}>
      {rows.map((row, index) => (
        <div key={row.id ?? index} data-ticket-id={row.id}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function AsideGroup({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="aside-card-group" data-aside-slot="group">
      <h3 className="aside-card-group-title">{heading}</h3>
      {children}
    </section>
  );
}

export function AsideTicket({ children }: { children: ReactNode }) {
  return (
    <div className="aside-card-ticket" data-aside-slot="ticket">
      {children}
    </div>
  );
}

function AsideArrow() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

const SAOC_CTA_CLASSES =
  'aside-card-cta inline-flex min-h-11 items-center rounded-[length:var(--radius-1)] bg-accent px-6 py-3 font-sans text-[14px] font-medium text-ink transition-colors duration-150 hover:bg-accent-soft outline-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]';

export interface AsideCtaProps extends DataAttrs {
  site: Site;
  href: string;
  label: string;
  /** Hidden below 1024px when the hero or main column of the page already links to the same href. */
  desktopOnly?: boolean;
}

/** Must be the card's last child. NOS: the NOS Button with the arrow. SAOC: the brass link. */
export function AsideCta({ site, href, label, desktopOnly = false, ...dataAttrs }: AsideCtaProps) {
  const desktopOnlyAttr = desktopOnly ? { 'data-aside-cta-desktop-only': '' } : {};
  if (site === 'nos') {
    return (
      <Button<typeof Link>
        as={Link}
        href={href}
        className="aside-card-cta"
        data-aside-slot="cta"
        {...desktopOnlyAttr}
        {...dataAttrs}
      >
        {label}
        <AsideArrow />
      </Button>
    );
  }
  return (
    <Link
      href={href}
      className={SAOC_CTA_CLASSES}
      data-aside-slot="cta"
      {...desktopOnlyAttr}
      {...dataAttrs}
    >
      {label}
    </Link>
  );
}
