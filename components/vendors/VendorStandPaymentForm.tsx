'use client';

import { useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';

import { PayfastRedirectForm } from '@/components/tickets/PayfastRedirectForm';
import { formatRand } from '@/components/nos/cheapest-admission';
import { ArrowIcon } from '@/components/tickets/keepsake/parts';
import {
  VENDOR_STAND_BOOTH_SIZES,
  VENDOR_STAND_BOOTH_SIZE_LABELS,
  type VendorStandBoothSizeValue,
} from '@/lib/vendor-stand-pricing';
import {
  VENDOR_STAND_PRICE_CHANGED_CODE,
  type VendorStandPriceQuote,
} from '@/lib/vendor-stand-price-quote';
import type { VendorOrderLine } from '@/lib/vendor-order-pricing';
import { VENDOR_STAND_FORFEITURE_NOTICE } from '@/lib/vendor-stand-forfeiture-notice';
import { useHydrated } from '@/lib/hooks/useHydrated';

/** The registered order as the server's charge prices it: what Pay Now will be charged. */
export interface VendorStandPaymentOrder {
  lines: VendorOrderLine[];
  totalCents: number;
}

/** Legacy records with no stored size: the whole order for each size the vendor may choose. */
export type VendorStandOrdersBySize = Record<VendorStandBoothSizeValue, VendorStandPaymentOrder>;

interface VendorStandPaymentFormProps {
  token: string;
  businessName: string;
  /** Legacy records with no stored size only: the size the radios open on. */
  initialBoothSize?: VendorStandBoothSizeValue;
  /** Per-size prices resolved on the server by the charge's own pricing function; null = none. */
  prices?: VendorStandPriceQuote[] | null;
  /** The registered order, shown read-only. Null (or absent) = a legacy record with no size. */
  order?: VendorStandPaymentOrder | null;
  /** Legacy records with no size: stand plus stored tables and chairs, per size. */
  orderBySize?: VendorStandOrdersBySize | null;
}

interface InitiateResponse {
  processUrl?: string;
  fields?: Record<string, string>;
  amount?: string;
  error?: string;
  /** Set (with `quotes`) when the displayed price is no longer the server's current price. */
  code?: string;
  quotes?: VendorStandPriceQuote[] | null;
  order?: VendorStandPaymentOrder | null;
}

const CENTS_PER_RAND = 100;

/**
 * Sentence telling the vendor the price changed after the page loaded (10 Dec usability redesign,
 * Brad mandate P1-9). It renders in a role="status" paragraph directly above the Total / Pay Now
 * block, beside the refreshed row prices and the aria-live total.
 */
const PRICE_CHANGED_NOTICE =
  'The price for your stand has changed since you opened this page. Please check the new total before you pay.';

/** Said just above Pay Now, so the move to the bank payment page is not a surprise. */
const PAYMENT_REDIRECT_NOTICE =
  "When you press Pay Now you will be taken to our secure payment partner's page to pay. You will come back here afterwards.";

/**
 * F29 (vendor-gated-registration-flow, M3) -- booth-size selector + forfeiture notice + pay
 * control. The selection OPENS on the stand size the vendor registered for (passed in by the
 * server page from the stored submission; Single Booth when it does not map), and the vendor
 * can change it. The charge follows the submitted selection only. */
export function VendorStandPaymentForm({
  token,
  businessName,
  initialBoothSize = 1,
  prices = null,
  order = null,
  orderBySize = null,
}: VendorStandPaymentFormProps) {
  const hydrated = useHydrated();
  const [boothSize, setBoothSize] = useState<VendorStandBoothSizeValue>(initialBoothSize);
  const [quotes, setQuotes] = useState<VendorStandPriceQuote[] | null>(prices);
  const [shownOrder, setShownOrder] = useState<VendorStandPaymentOrder | null>(order);
  const [sizeOrders, setSizeOrders] = useState<VendorStandOrdersBySize | null>(orderBySize);
  // A 409's order for a sizeless record that had no per-size orders: used for that size only.
  const [adopted, setAdopted] = useState<{
    size: VendorStandBoothSizeValue;
    order: VendorStandPaymentOrder;
  } | null>(null);
  const [priceChanged, setPriceChanged] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // Set synchronously before the first await so two submit events in the same tick cannot both
  // POST (state alone is a stale closure until the next render). Cleared on any non-redirect end.
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [redirect, setRedirect] = useState<{ processUrl: string; fields: Record<string, string> } | null>(
    null,
  );

  // Prices arrive already resolved on the server by the same function the charge uses; nothing
  // is computed here. POST /api/vendors/stand-payment/initiate still re-derives the amount from
  // the submitted size, including the "no active show configured" refusal shown via `error`.
  const quoteFor = (size: VendorStandBoothSizeValue) =>
    quotes?.find((quote) => quote.size === size) ?? null;
  const selectedQuote = quoteFor(boothSize);
  // The order the charge will be: the registered one, or for a sizeless record the one for the size
  // chosen (stand plus the stored extras), so what is shown and posted equals the server total.
  const chosenOrder =
    shownOrder ??
    sizeOrders?.[boothSize] ??
    (adopted && adopted.size === boothSize ? adopted.order : null);
  const extraLines = shownOrder ? [] : (chosenOrder?.lines.filter((l) => l.key !== 'stand') ?? []);
  const totalRand = chosenOrder ? chosenOrder.totalCents / CENTS_PER_RAND : (selectedQuote?.amount ?? null);

  async function handlePay() {
    setSubmitting(true);
    setError(null);
    setPriceChanged(false);
    let redirected = false;
    try {
      // expectedAmountCents is the amount on screen, as the server gave it. The server compares
      // it with its own current price and refuses (no payment attempt) when they differ.
      const res = await fetch('/api/vendors/stand-payment/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          shownOrder
            ? { token, expectedAmountCents: shownOrder.totalCents }
            : chosenOrder
              ? { token, boothSize, expectedAmountCents: chosenOrder.totalCents }
              : {
                token,
                boothSize,
                ...(selectedQuote ? { expectedAmountCents: selectedQuote.amountCents } : {}),
              },
        ),
      });
      const body = (await res.json()) as InitiateResponse;
      if (res.status === 409 && body.code === VENDOR_STAND_PRICE_CHANGED_CODE) {
        // Never redirect on a price change: show the current amounts and let the vendor press
        // Pay Now again deliberately. Quotes the server could not price leave the page as is.
        if (body.quotes) setQuotes(body.quotes);
        if (body.order) {
          const fresh = body.order;
          if (shownOrder) setShownOrder(fresh);
          else if (sizeOrders) setSizeOrders({ ...sizeOrders, [boothSize]: fresh });
          else setAdopted({ size: boothSize, order: fresh });
        }
        setPriceChanged(true);
        return;
      }
      if (!res.ok || !body.processUrl || !body.fields) {
        setError(body.error ?? 'Failed to start payment. Please try again.');
        return;
      }
      redirected = true;
      setRedirect({ processUrl: body.processUrl, fields: body.fields });
    } catch {
      setError('Failed to reach the server. Please try again.');
    } finally {
      if (!redirected) inFlight.current = false;
      setSubmitting(false);
    }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    void handlePay();
  }

  if (redirect) {
    return <PayfastRedirectForm processUrl={redirect.processUrl} fields={redirect.fields} />;
  }

  return (
    // method="post" and no action: a pre-hydration submit can never rewrite the URL and drop `?token=`.
    <form method="post" className="space-y-8" onSubmit={handleSubmit}>
      <p className="font-sans text-[15px] text-ink">
        Stand payment for <strong>{businessName}</strong>.
      </p>

      {shownOrder ? (
        <ul data-registered-order="" className="space-y-2 border border-rule bg-ivory px-4 py-3">
          {shownOrder.lines.map((line) => (
            <li
              key={line.key}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 font-sans text-[16px] text-ink"
            >
              <span>
                {line.label}
                {line.key === 'stand' ? '' : ` × ${line.quantity}`}
                {line.key !== 'stand' && line.unitAmountCents !== null
                  ? ` at ${formatRand(line.unitAmountCents / CENTS_PER_RAND)} each`
                  : ''}
              </span>
              <strong className="font-semibold tabular-nums">
                {line.lineAmountCents === null ? '' : formatRand(line.lineAmountCents / CENTS_PER_RAND)}
              </strong>
            </li>
          ))}
        </ul>
      ) : (
      <fieldset className="space-y-3">
        <legend className="nos-form-label">
          Stand size
        </legend>
        {VENDOR_STAND_BOOTH_SIZES.map((size) => {
          const quote = quoteFor(size);
          return (
          <label
            key={size}
            className="flex items-center gap-3 border border-rule bg-ivory px-4 py-3 font-sans text-[16px] text-ink"
          >
            <input
              type="radio"
              name="boothSize"
              value={size}
              checked={boothSize === size}
              disabled={!hydrated}
              onChange={() => setBoothSize(size)}
              className="size-6 accent-primary outline-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]"
            />
            <span>{VENDOR_STAND_BOOTH_SIZE_LABELS[size]}</span>
            {quote ? (
              <span className="ml-auto text-right">
                <strong data-stand-price="" className="font-semibold tabular-nums">
                  {formatRand(quote.amount)}
                </strong>
                {quote.regularAmount !== null ? (
                  <span className="block font-sans text-[14px] text-ink">
                    {`Early-bird ${formatRand(quote.amount)}, then ${formatRand(quote.regularAmount)}`}
                  </span>
                ) : null}
              </span>
            ) : null}
          </label>
          );
        })}
      </fieldset>
      )}

      {extraLines.length > 0 ? (
        <ul data-registered-extras="" className="space-y-2 border border-rule bg-ivory px-4 py-3">
          {extraLines.map((extra) => (
            <li
              key={extra.key}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 font-sans text-[16px] text-ink"
            >
              <span>
                {`${extra.label} × ${extra.quantity}`}
                {extra.unitAmountCents !== null
                  ? ` at ${formatRand(extra.unitAmountCents / CENTS_PER_RAND)} each`
                  : ''}
              </span>
              <strong className="font-semibold tabular-nums">
                {extra.lineAmountCents === null ? '' : formatRand(extra.lineAmountCents / CENTS_PER_RAND)}
              </strong>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="border border-rule bg-bone px-4 py-3 font-sans text-[16px] text-ink" role="note">
        {VENDOR_STAND_FORFEITURE_NOTICE}
      </div>

      {error && (
        <p
          className="flex items-start gap-2 rounded-sm border-2 border-[var(--status-error)] px-4 py-3 font-sans text-[16px] font-medium text-[var(--status-error)]"
          role="alert"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </p>
      )}

      {priceChanged ? (
        <p role="status" className="font-sans text-[16px] font-medium text-ink">
          {PRICE_CHANGED_NOTICE}
        </p>
      ) : null}

      <p className="font-sans text-[16px] text-ink">{PAYMENT_REDIRECT_NOTICE}</p>

      <div data-catalogue-total="" className="nk-checkout-total">
        {totalRand !== null ? (
          <p aria-live="polite" aria-atomic="true">
            Total <strong>{formatRand(totalRand)}</strong>
          </p>
        ) : null}
        <button
          type="submit"
          className="nk-btn nk-cta"
          disabled={submitting || !hydrated}
        >
          {submitting ? (
            'Starting payment…'
          ) : (
            <>
              Pay Now
              <ArrowIcon />
            </>
          )}
        </button>
      </div>
    </form>
  );
}
