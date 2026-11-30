'use client';

// The buy row of one keepsake ticket (goldens/f18b HANDOFF section 3.1): price, stepper and the
// one CTA, or the words of the state that mask them. A higher state hides every slot a lower one
// would show, and a ticket that is not on sale carries no button at all. The CTA is a plain link
// to the checkout screen, so quantity (and the chosen day) travel in the URL: checkout owns the
// real limits and the stepper here is presentational.

import Link from 'next/link';
import { useEffect, useState, type MouseEvent } from 'react';

import { formatRand } from '@/components/nos/cheapest-admission';
import { MAX_TICKETS_PER_BOOKING } from '@/lib/cart';
import { TICKET_COPY, type TicketProduct } from '@/lib/data/ticket-presentation';

import { useHubOrder } from './HubOrder';
import { ArrowIcon, MinusIcon, PlusIcon, TicketPrice } from './parts';
import type { KeepsakeCardVm } from './types';

const MIN_QUANTITY = 1;
const MAX_QUANTITY = 10;

interface BuyBlockProps {
  vm: KeepsakeCardVm;
  /** The name the stepper group is labelled with. */
  name: string;
  product: TicketProduct;
  /** The chosen day (Day Pass only), appended to the checkout link. */
  day?: string | null;
  /** Day Pass only: called instead of following the link while no day is chosen. */
  onMissingDay?: () => void;
  // The CMS name of the regular SKU that follows an early-bird SKU.
  regularName?: string | null;
}

function checkoutHref(slug: string, quantity: number, day: string | null | undefined): string {
  const query = new URLSearchParams({ quantity: String(quantity) });
  if (day) query.set('day', day);
  return `/tickets/${slug}?${query.toString()}`;
}

// Only a plain primary click is held for the missing day. A modified or middle click opens the
// checkout as any link does, and the checkout asks for the day itself (r45b).
function isPlainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function BuyBlock({
  vm,
  name,
  product,
  day = null,
  regularName = null,
  onMissingDay,
}: BuyBlockProps) {
  // On the hub a shared selection exists (HubOrderProvider): the stepper writes into it, starts at
  // 0 and the one order bar carries the CTA. Without it (the programme page) the card links itself.
  const order = useHubOrder();
  const ordering = order !== null;
  const [quantity, setQuantity] = useState(ordering ? 0 : MIN_QUANTITY);
  const setOrderDay = order?.setDay;
  const slug = vm.slug;
  useEffect(() => {
    if (setOrderDay) setOrderDay(slug, day);
  }, [setOrderDay, slug, day]);

  if (vm.state === 'salesClosed') return null;

  // Workshop tickets are not on sale yet (Brad, 19 Nov 2026): the card states its price and
  // "Coming soon", never a stepper or a buy link. Checkout refuses them server-side as well.
  if (product.kind === 'workshop') {
    return (
      <div className="nk-buy">
        <div>
          {vm.price !== null ? <TicketPrice price={vm.price} each muted={false} /> : null}
          <span className="nk-chip">{TICKET_COPY.comingSoon}</span>
        </div>
      </div>
    );
  }

  if (vm.state === 'pricePending' || vm.price === null) {
    return (
      <div className="nk-buy">
        <div className="nk-pending">
          <span className="nk-price is-pending">{TICKET_COPY.pricePending}</span>
          <span className="nk-chip">{TICKET_COPY.chip}</span>
          <p className="nk-note">{TICKET_COPY.pendingNote}</p>
        </div>
      </div>
    );
  }

  const each = product.each;
  if (vm.state === 'earlyBirdSoldOut') {
    return (
      <div className="nk-buy">
        <div>
          <TicketPrice price={vm.price} each={each} muted />
          <p className="nk-was">
            <s>{TICKET_COPY.earlyBirdPriceStruck}</s>
            {` ${TICKET_COPY.earlyBirdSoldOut}`}
          </p>
          {vm.regularPrice !== null ? (
            <p className="nk-was">{`The ${regularName ?? product.name} is now ${formatRand(vm.regularPrice)}.`}</p>
          ) : null}
        </div>
      </div>
    );
  }

  if (vm.state === 'soldOut') {
    return (
      <div className="nk-buy">
        <div>
          <TicketPrice price={vm.price} each={each} muted />
          <p className="nk-was">{TICKET_COPY.soldOutLine}</p>
        </div>
      </div>
    );
  }

  const isPass = product.kind === 'pass';
  const scarcity = vm.scarcity;
  const max =
    !isPass && scarcity
      ? Math.max(MIN_QUANTITY, Math.min(MAX_QUANTITY, scarcity.remaining))
      : MAX_QUANTITY;
  const floor = ordering ? 0 : MIN_QUANTITY;
  // The booking's ceiling bounds the hub as a whole, not one card.
  const roomLeft = order
    ? MAX_TICKETS_PER_BOOKING - (order.ticketCount - order.quantityOf(vm.slug))
    : max;
  const top = Math.max(floor, Math.min(max, roomLeft));
  const current = Math.min(quantity, top);
  function choose(next: number) {
    setQuantity(next);
    order?.setQuantity(vm.slug, next, vm.price ?? 0);
  }
  const earlyBirdLine =
    (isPass && vm.slug.endsWith('early-bird')) || (!isPass && vm.regularPrice !== null)
      ? vm.regularPrice !== null
        ? `Early-bird ${formatRand(vm.price)}, then ${formatRand(vm.regularPrice)}`
        : TICKET_COPY.earlyBirdPriceStruck
      : null;

  return (
    <div className="nk-buy">
      <div>
        <TicketPrice price={vm.price} each={each} muted={false} />
        {earlyBirdLine ? <p className="nk-was">{earlyBirdLine}</p> : null}
      </div>
      <div
        data-ticket-stepper=""
        data-max={top}
        className="nk-stepper"
        role="group"
        aria-label={`${name} ${TICKET_COPY.stepperLabelSuffix}`}
      >
        <button
          type="button"
          aria-label={TICKET_COPY.fewer}
          disabled={current <= floor}
          onClick={() => choose(Math.max(floor, current - 1))}
        >
          <MinusIcon />
        </button>
        <output aria-live="polite">{current}</output>
        <button
          type="button"
          aria-label={TICKET_COPY.more}
          disabled={current >= top}
          onClick={() => choose(Math.min(top, current + 1))}
        >
          <PlusIcon />
        </button>
      </div>
      {ordering ? null : (
        <Link
          data-ticket-cta=""
          className="nk-btn nk-cta"
          href={checkoutHref(vm.slug, current, day)}
          onClick={
            onMissingDay && !day
              ? (event) => {
                  if (!isPlainClick(event)) return;
                  event.preventDefault();
                  onMissingDay();
                }
              : undefined
          }
        >
          {TICKET_COPY.buy}
          <ArrowIcon />
        </Link>
      )}
    </div>
  );
}
