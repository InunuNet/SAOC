'use client';

// The tickets hub is the order form: every on-sale card's stepper writes into ONE shared
// selection, and one order bar carries the total and the one CTA to the details step. There is no
// saved basket and no cart page: the selection lives in this provider and travels in the URL
// (`/tickets/order?items=vip:2,day-visitor@2027-09-25:3`). A page without the provider (the
// programme page) keeps each card's own link mode.
import Link from 'next/link';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { formatRand } from '@/components/nos/cheapest-admission';
import {
  computeCartTotal,
  MAX_TICKETS_PER_BOOKING,
  serialiseOrderItems,
  type OrderItem,
} from '@/lib/cart';
import { TICKET_COPY } from '@/lib/data/ticket-presentation';

import { ArrowIcon } from './parts';

export const ORDER_PATH = '/tickets/order';

interface OrderLine {
  quantity: number;
  day: string | null;
  // The server-resolved price the card showed (the same `vm.price` the card prints).
  price: number;
}

interface HubOrderValue {
  /** Tickets chosen on every card together. */
  ticketCount: number;
  quantityOf: (slug: string) => number;
  setQuantity: (slug: string, quantity: number, price: number) => void;
  setDay: (slug: string, day: string | null) => void;
  lines: Record<string, OrderLine>;
}

const HubOrderContext = createContext<HubOrderValue | null>(null);

/** The shared hub selection, or null on a page that has none (the card then links on its own). */
export function useHubOrder(): HubOrderValue | null {
  return useContext(HubOrderContext);
}

/** The order link for the selected lines, in the order the buyer chose them. */
export function orderHref(lines: Record<string, OrderLine>): string {
  const items: OrderItem[] = Object.entries(lines).map(([slug, line]) => ({
    slug,
    day: line.day,
    quantity: line.quantity,
  }));
  return `${ORDER_PATH}?items=${serialiseOrderItems(items)}`;
}

export function HubOrderProvider({ children }: { children: ReactNode }) {
  const [lines, setLines] = useState<Record<string, OrderLine>>({});

  const setQuantity = useCallback((slug: string, quantity: number, price: number) => {
    setLines((prev) => {
      const { [slug]: previous, ...rest } = prev;
      if (quantity <= 0)
        return previous?.day ? { ...rest, [slug]: { ...previous, quantity: 0 } } : rest;
      // An existing line keeps its place, so the order reads in the order it was chosen.
      return { ...rest, [slug]: { day: previous?.day ?? null, quantity, price } };
    });
  }, []);

  const setDay = useCallback((slug: string, day: string | null) => {
    setLines((prev) => ({
      ...prev,
      [slug]: { quantity: prev[slug]?.quantity ?? 0, price: prev[slug]?.price ?? 0, day },
    }));
  }, []);

  const value = useMemo<HubOrderValue>(() => {
    const ticketCount = Object.values(lines).reduce((sum, line) => sum + line.quantity, 0);
    return {
      lines,
      ticketCount,
      quantityOf: (slug) => lines[slug]?.quantity ?? 0,
      setQuantity,
      setDay,
    };
  }, [lines, setQuantity, setDay]);

  return <HubOrderContext.Provider value={value}>{children}</HubOrderContext.Provider>;
}

// The total is the cart math over the cards' own prices: the same helper the details step uses.
function selectedTotal(lines: Record<string, OrderLine>): number {
  const selected = Object.entries(lines).filter(([, line]) => line.quantity > 0);
  return computeCartTotal(
    Object.fromEntries(selected.map(([slug, line]) => [slug, line.quantity])),
    selected.map(([slug, line]) => ({
      slug,
      price: line.price,
      soldOut: false,
      requiresDaySelection: false,
    }))
  );
}

/** The one order bar: total and the one CTA, built only from the existing checkout total row. */
export function HubOrderBar() {
  const order = useHubOrder();
  const [hintRequested, setHintRequested] = useState(false);
  const hintRef = useRef<HTMLParagraphElement>(null);
  if (!order) return null;

  const selected = Object.fromEntries(
    Object.entries(order.lines).filter(([, line]) => line.quantity > 0)
  );
  const empty = order.ticketCount < 1 || order.ticketCount > MAX_TICKETS_PER_BOOKING;

  return (
    <section className="nk-section" data-hub-order="">
      <div data-nos-wrap="">
        <div data-catalogue-total="" className="nk-checkout-total">
          <p aria-live="polite" aria-atomic="true">
            Total <strong data-hub-order-total="">{formatRand(selectedTotal(selected))}</strong>
          </p>
          {empty ? (
            <button
              type="button"
              data-order-cta=""
              className="nk-btn nk-cta"
              aria-describedby="hub-order-hint"
              onClick={() => {
                setHintRequested(true);
                hintRef.current?.focus();
              }}
            >
              {TICKET_COPY.buy}
              <ArrowIcon />
            </button>
          ) : (
            <Link data-order-cta="" className="nk-btn nk-cta" href={orderHref(selected)}>
              {TICKET_COPY.buy}
              <ArrowIcon />
            </Link>
          )}
        </div>
        <p id="hub-order-hint" ref={hintRef} tabIndex={-1} role="status" className="nk-hint">
          {hintRequested && order.ticketCount < 1 ? TICKET_COPY.buyHint : ''}
        </p>
      </div>
    </section>
  );
}
