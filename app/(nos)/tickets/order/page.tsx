import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';

import { NosHero } from '@/components/nos/NosHero';
import { SalesClosedNotice, TicketPurchaseForm } from '@/components/tickets';
import type { TicketTypeCardData } from '@/components/tickets';
import { TicketBuyCrumbs } from '@/components/tickets/TicketBuyCrumbs';
import { TicketCard } from '@/components/tickets/keepsake';
import { isDayClosed } from '@/components/tickets/keepsake/days';
import type { KeepsakeDay } from '@/components/tickets/keepsake/types';
import { parseOrderItems, type OrderItem } from '@/lib/cart';
import { resolveEffectivePrice } from '@/lib/checkout-reservation';
import {
  getAdmissionSoldOutBySlug,
  loadTicketCardViewModels,
} from '@/lib/data/admission-availability';
import { withholdPlaceholderProse } from '@/lib/data/show-pages';
import {
  fetchTicketTypeBySlug,
  isHiddenDemoProduct,
  type SanityTicketType,
} from '@/lib/data/ticket-type-lookup';
import { productIdForSlug, TICKET_COPY } from '@/lib/data/ticket-presentation';
import { buildPageMetadata } from '@/lib/seo';
import { buildShowWindow, computeShowDays } from '@/lib/show-window-lookup';
import { resolveActiveShow } from '@/lib/show-resolution';
import { isRestrictedTicketSlug } from '@/lib/speakers-partner';
import { isTicketOnSale, qaFixturesAllowed } from '@/lib/ticket-on-sale';
import { requestPaymentsLive } from '@/lib/request-deploy-env';
import { sanityFetch } from '@/sanity/lib/fetch';
import { activeShowWindowQuery, nationalShowSalesQuery } from '@/sanity/queries';

// The hub is the order form (Brad, 30 Nov 2026): `/tickets/order?items=vip:2,day-visitor@2027-09-25:3`
// is the details step for every line chosen there. Per request, like the one-type buy screen:
// stock and prices are read live.
export const dynamic = 'force-dynamic';

const FALLBACK_SALES_CLOSED = 'Ticket sales are not yet open — check back soon.';

export const metadata: Metadata = buildPageMetadata({
  title: 'Tickets',
  description: TICKET_COPY.buyHint,
  path: '/tickets/order',
});

interface Props {
  searchParams: Promise<{ items?: string | string[] }>;
}

interface SalesState {
  salesOpen?: boolean | null;
}

interface ShowActivation {
  _id: string;
  active: boolean | null;
  startDate?: unknown;
  endDate?: unknown;
}

interface OrderLine {
  doc: SanityTicketType;
  card: TicketTypeCardData;
  item: OrderItem;
  showDays: string[];
}

// A line that cannot be bought is named with the words the hub already uses for that state.
interface DroppedLine {
  name: string;
  message: string;
}

function toCardData(
  doc: SanityTicketType,
  soldOut: boolean
): { card: TicketTypeCardData; price: number } {
  const price =
    resolveEffectivePrice({
      price: doc.price,
      regularPrice: doc.regularPrice ?? null,
      earlyBirdCutoff: doc.earlyBirdCutoff ?? null,
      now: new Date(),
    }) ?? doc.price;
  return {
    price,
    card: {
      slug: doc.slug,
      name: doc.name,
      price,
      regularPrice: doc.regularPrice ?? null,
      description: doc.description,
      soldOut,
      provisional: doc.provisional === true,
      requiresDaySelection: doc.requiresDaySelection === true,
      requiresRegistration: doc.requiresRegistration === true,
      cancellationTerms: doc.cancellationTerms ?? null,
    },
  };
}

const TICKET_NAME_LIST = new Intl.ListFormat('en-ZA', { style: 'long', type: 'conjunction' });

// The hero lede follows the basket (round-2 G5). No lines: the existing hint. One line: that
// ticket type's own Sanity description, as its buy page shows it. Two or more: the ticket names
// as a list. The 2+ wording is interim and awaiting Lee-Ann's order-page subtext; when it
// arrives it replaces the list. The joining word is formatting, not new copy.
function orderHeroLede(lines: OrderLine[]): string {
  if (lines.length === 0) return TICKET_COPY.buyHint;
  if (lines.length === 1) {
    const description = lines[0].doc.description?.trim();
    return description ? description : TICKET_COPY.buyHint;
  }
  return TICKET_NAME_LIST.format(lines.map((line) => line.doc.name));
}

export default async function TicketOrderPage({ searchParams }: Props) {
  const query = await searchParams;
  const items = parseOrderItems(query.items);

  const [docs, salesState, allShows] = await Promise.all([
    Promise.all(items.map((item) => fetchTicketTypeBySlug(item.slug))),
    sanityFetch<SalesState>({
      query: nationalShowSalesQuery,
      tags: ['nationalShow', 'sanity'],
      live: true,
    }),
    sanityFetch<ShowActivation[]>({ query: activeShowWindowQuery, tags: ['show', 'sanity'], live: true }),
  ]);
  const activeShowId = resolveActiveShow(allShows ?? []);
  const showDoc = activeShowId ? (allShows ?? []).find((s) => s._id === activeShowId) : null;
  const showWindow = buildShowWindow(showDoc ?? null);
  const allDays = showWindow ? computeShowDays(showWindow) : [];
  const salesOpen = salesState?.salesOpen === true;

  const paymentsLive = await requestPaymentsLive();
  const found = items.flatMap((item, index) => {
    const doc = docs[index];
    return doc && !isHiddenDemoProduct(doc, paymentsLive) && !isRestrictedTicketSlug(doc.slug)
      ? [{ item, doc }]
      : [];
  });
  const soldOutBySlug = salesOpen
    ? await getAdmissionSoldOutBySlug(
        found.map(({ doc }) => doc),
        activeShowId,
        { live: true }
      )
    : {};

  const lines: OrderLine[] = [];
  const dropped: DroppedLine[] = [];
  for (const { item, doc } of found) {
    const soldOut = soldOutBySlug[doc.slug] === true;
    if (doc.isWorkshopSession) {
      dropped.push({ name: doc.name, message: TICKET_COPY.comingSoon });
      continue;
    }
    const onSale = isTicketOnSale({
      doc,
      activeShowId,
      salesOpen,
      soldOut,
      now: new Date(),
      qaFixturesAllowed: qaFixturesAllowed(process.env, paymentsLive),
    }).onSale;
    if (!onSale) {
      if (soldOut) dropped.push({ name: doc.name, message: TICKET_COPY.soldOutLine });
      continue;
    }
    const excluded = doc.excludedDays ?? [];
    lines.push({
      doc,
      item,
      card: toCardData(doc, soldOut).card,
      showDays: allDays.filter((day) => !excluded.includes(day)),
    });
  }

  const needsCounts = lines.some((line) => productIdForSlug(line.doc.slug) === 'day');
  const dayCounts: KeepsakeDay[] | null = needsCounts
    ? ((await loadTicketCardViewModels({ live: true })).cards.day?.days ?? null)
    : null;
  const dayCountsBySlug: Record<string, KeepsakeDay[]> = {};
  for (const line of lines) {
    if (dayCounts && productIdForSlug(line.doc.slug) === 'day') {
      dayCountsBySlug[line.doc.slug] = dayCounts;
    }
  }
  const showDaysBySlug = Object.fromEntries(lines.map((line) => [line.doc.slug, line.showDays]));
  const initialLines = Object.fromEntries(
    lines.map((line) => {
      const counts = dayCountsBySlug[line.doc.slug];
      const count = counts?.find((c) => c.day === line.item.day);
      const day =
        line.item.day && line.showDays.includes(line.item.day) && !(count && isDayClosed(count))
          ? line.item.day
          : null;
      return [line.doc.slug, { quantity: line.item.quantity, day }];
    })
  );
  const showProvisional = !withholdPlaceholderProse();
  // One summary card per line. A single line keeps it above the form; several lines put each card
  // at the head of its own section (NOS Design TH-R1).
  const multi = lines.length > 1;
  const summaries: Record<string, ReactNode> = {};
  for (const line of lines) {
    const productId = productIdForSlug(line.doc.slug);
    if (!productId) continue;
    summaries[line.doc.slug] = (
      <div key={line.doc.slug} className="nk-wrap nk-checkout-summary lg:max-w-[560px]">
        <TicketCard
          photoPriority="normal"
          productId={productId}
          variant="summary"
          headingLevel="p"
          day={line.card.requiresDaySelection ? initialLines[line.doc.slug].day : null}
          provisionalPrice={line.card.provisional}
          name={line.doc.name}
          vm={{
            slug: line.doc.slug,
            name: line.doc.name,
            state: 'available',
            price: line.card.price,
            regularPrice: null,
            scarcity: null,
            days: null,
          }}
        />
      </div>
    );
  }

  return (
    <>
      <NosHero
        route="/tickets/order"
        title="Tickets"
        lede={orderHeroLede(lines)}
        crumbs={<TicketBuyCrumbs />}
        priority
      />
      <div data-nos-wrap data-ticket-body className="pb-12 pt-10 md:pt-16">
        <div className="lg:max-w-4xl">
          {!salesOpen ? <SalesClosedNotice message={FALLBACK_SALES_CLOSED} /> : null}
          {dropped.map((line) => (
            <div key={line.name} className="nk-closed" role="status">
              <p className="font-serif text-[20px] text-ink">{`${line.name}: ${line.message}`}</p>
            </div>
          ))}
          {lines.length === 0 ? (
            <p className="nk-hint">
              {TICKET_COPY.buyHint}{' '}
              <Link href="/national-show/tickets">Back to tickets</Link>
            </p>
          ) : (
            <>
              {multi ? null : summaries[lines[0].doc.slug]}
              <TicketPurchaseForm
                ticketTypes={lines.map((line) => line.card)}
                lineSummaries={multi ? summaries : undefined}
                showDays={[]}
                showDaysBySlug={showDaysBySlug}
                initialLines={initialLines}
                dayCountsBySlug={dayCountsBySlug}
                showProvisional={showProvisional}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}
