import type { Metadata } from 'next';
import Link from 'next/link';
import { cache } from 'react';

import { AnalyticsMarker } from '@/components/analytics/AnalyticsMarker';
import { PurchaseEvent, type FunnelItem } from '@/components/analytics/FunnelEvents';
import { NosHero } from '@/components/nos/NosHero';
import { NosSection } from '@/components/nos/NosSection';
import { ConfirmationPoller } from '@/components/tickets/ConfirmationPoller';
import { ConfirmedTicketList } from '@/components/tickets/ConfirmedTicketList';
import { client } from '@/sanity/lib/client';
import { ticketsPageQuery } from '@/sanity/queries';
import { purchaseDedupeKey } from '@/lib/analytics/purchase-key';
import { normalizeBookingRefParam } from '@/lib/booking-ref';
import {
  getConfirmedOrderForDisplay as getConfirmedOrderUncached,
  type ConfirmedOrderDisplay,
} from '@/lib/orders';
import { resolveMissingOrder, type MissingOrderOutcome } from '@/lib/booking-not-found';
import { loadConfirmedTicketTitles } from '@/lib/ticket-pdf-data';
import { getTicketStatus } from '@/lib/ticket-status';

// F1 (confirmation-page-qr-and-download) — this page reads live Firestore via the Admin SDK
// (getConfirmedOrderForDisplay, ticketing-multi-line-item-cart-ui F3) on every request, so it
// cannot be statically prerendered or ISR-cached — same reasoning as
// app/(nos)/tickets/page.tsx's force-dynamic.
export const dynamic = 'force-dynamic';

interface TicketsPageCopy {
  confirmationSuccessHeading?: string | null;
  confirmationSuccessMessage?: string | null;
  ticketIncludesNote?: string | null;
  downloadTicketButtonLabel?: string | null;
  confirmationNotFoundMessage?: string | null;
}

const BOOKING_NOT_FOUND_TITLE = 'Booking not found';

// nos-critique-r19 F1 — generateMetadata and the page share one lookup per request.
const getConfirmedOrderForDisplay = cache(getConfirmedOrderUncached);
const getCachedTicketStatus = cache(getTicketStatus);

// Not found = no confirmed order AND (an empty ref, no ticket status for the ref, or a paid ticket
// that still matches no order on a fresh read): the same status lookup /api/tickets/status uses.
// A failed lookup is not "not found"; the caller keeps the poller.
const resolveMissing = cache(
  async (bookingRef: string): Promise<MissingOrderOutcome<ConfirmedOrderDisplay>> => {
    if (bookingRef.length === 0) return { kind: 'not-found' };
    try {
      return await resolveMissingOrder(await getCachedTicketStatus(bookingRef), () =>
        getConfirmedOrderUncached(bookingRef)
      );
    } catch (error) {
      console.error('[tickets/confirmation] Failed to look up ticket status:', error);
      return { kind: 'poll' };
    }
  }
);

// Per-order payment-return page: never indexed, whichever arm resolves.
const NOINDEX: Metadata = { robots: { index: false, follow: false } };

// One purchase line per ticket type: how many, and the per-ticket price (the type itself is not sent).
// Declared before generateMetadata so the SEO check (polish-wave F3 A1), which reads every return
// between generateMetadata and the next async function, sees only the metadata returns.
function purchaseItemsOf(positions: ConfirmedOrderDisplay['positions']): FunnelItem[] {
  const byType = new Map<string, { quantity: number; amount: number }>();
  for (const position of positions) {
    const line = byType.get(position.ticketType) ?? { quantity: 0, amount: 0 };
    byType.set(position.ticketType, {
      quantity: line.quantity + 1,
      amount: line.amount + position.amount,
    });
  }
  return [...byType.values()].map((line) => ({
    quantity: line.quantity,
    price: line.amount / line.quantity,
  }));
}

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ ref?: string | string[] }>;
}): Promise<Metadata> {
  const { ref } = await searchParams;
  const bookingRef = normalizeBookingRefParam(ref);
  try {
    const confirmedOrder =
      bookingRef.length > 0 ? await getConfirmedOrderForDisplay(bookingRef) : null;
    if (confirmedOrder) return { ...NOINDEX };
  } catch {
    // The page surfaces the order lookup's error itself; the title keeps the site default.
    return { ...NOINDEX };
  }
  return (await resolveMissing(bookingRef)).kind === 'not-found'
    ? { title: BOOKING_NOT_FOUND_TITLE, ...NOINDEX }
    : { ...NOINDEX };
}

async function BookingNotFound() {
  const copy = await client?.fetch<TicketsPageCopy>(ticketsPageQuery).catch(() => null);
  const confirmationNotFoundMessage =
    copy?.confirmationNotFoundMessage ?? "We couldn't find a booking for that reference.";

  return (
    <>
      <NosHero
        route="/tickets/confirmation"
        title={BOOKING_NOT_FOUND_TITLE}
        lede={confirmationNotFoundMessage}
        priority
      />
      <NosSection>
        <div className="nk-state">
          <Link href="/tickets" className="nk-btn nk-cta">
            Back to tickets
          </Link>
        </div>
      </NosSection>
    </>
  );
}

export default async function TicketConfirmationPage({
  searchParams,
}: {
  searchParams: Promise<{ ref?: string | string[] }>;
}) {
  const { ref } = await searchParams;
  const bookingRef = normalizeBookingRefParam(ref);

  let confirmedOrder =
    bookingRef.length > 0 ? await getConfirmedOrderForDisplay(bookingRef) : null;

  if (!confirmedOrder) {
    const missing = await resolveMissing(bookingRef);
    if (missing.kind === 'order') confirmedOrder = missing.order;
    else if (missing.kind === 'not-found') return <BookingNotFound />;
  }

  if (!confirmedOrder) {
    return (
      <>
        <NosHero route="/tickets/confirmation" title="Tickets" priority />
        <ConfirmationPoller bookingRef={bookingRef} />
      </>
    );
  }

  const copy = await client?.fetch<TicketsPageCopy>(ticketsPageQuery).catch(() => null);
  const confirmationSuccessHeading = copy?.confirmationSuccessHeading ?? "You're booked in";
  const confirmationSuccessMessage =
    copy?.confirmationSuccessMessage ?? 'Thank you — your payment is confirmed.';
  const ticketIncludesNote = copy?.ticketIncludesNote ?? '';
  const downloadTicketButtonLabel = copy?.downloadTicketButtonLabel ?? 'Download ticket';

  const { positions } = confirmedOrder;
  const ticketTitles = await loadConfirmedTicketTitles(positions);
  const orderTotal = positions.reduce((sum, position) => sum + position.amount, 0);
  const isLiveOrder = confirmedOrder.env === 'live';

  return (
    <>
      {isLiveOrder ? null : <AnalyticsMarker kind="test" />}
      <PurchaseEvent
        facts={{
          total: orderTotal,
          items: purchaseItemsOf(positions),
          // Only a paid or checked-in order is ever returned here, so the page itself proves paid.
          paid: positions.length > 0,
          realness: isLiveOrder ? 'real' : 'test',
          testMode: !isLiveOrder,
        }}
        dedupeKey={purchaseDedupeKey(confirmedOrder.orderId)}
      />
      <NosHero
        route="/tickets/confirmation"
        title={confirmationSuccessHeading}
        lede={confirmationSuccessMessage}
        priority
      />
      <NosSection>
        <div className="mx-auto max-w-[600px] text-center">
          <p className="font-sans text-[15px] font-medium text-ink">
            {positions.length} {positions.length === 1 ? 'ticket' : 'tickets'} · Total R
            {orderTotal.toFixed(2)}
          </p>

          <ConfirmedTicketList
            confirmedOrder={confirmedOrder}
            downloadTicketButtonLabel={downloadTicketButtonLabel}
            ticketTitles={ticketTitles}
          />

          {ticketIncludesNote ? (
            <p className="mt-6 border-t border-rule pt-6 font-sans text-[13px] leading-relaxed text-muted">
              {ticketIncludesNote}
            </p>
          ) : null}

          <Link
            href="/tickets"
            className="mt-8 inline-block py-0.5 font-sans text-[14px] text-ink underline underline-offset-2 hover:text-accent"
          >
            Back to tickets
          </Link>
        </div>
      </NosSection>
    </>
  );
}
