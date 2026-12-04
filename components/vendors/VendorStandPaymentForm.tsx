'use client';

import { useRef, useState } from 'react';
import { CircleAlert } from 'lucide-react';

import { OzowSandboxTestModeBanner } from '@/components/tickets/OzowSandboxTestModeBanner';
import { PayfastRedirectForm } from '@/components/tickets/PayfastRedirectForm';
import { TicketingTestPayNotice } from '@/components/tickets/TicketingTestPayNotice';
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
import { VENDOR_STAND_FORFEITURE_NOTICE } from '@/lib/vendor-stand-forfeiture-notice';
import { useHydrated } from '@/lib/hooks/useHydrated';

interface VendorStandPaymentFormProps {
  token: string;
  businessName: string;
  /** Stand size the vendor registered for, decided server-side; the vendor can still change it. */
  initialBoothSize?: VendorStandBoothSizeValue;
  /** Per-size prices resolved on the server by the charge's own pricing function; null = none. */
  prices?: VendorStandPriceQuote[] | null;
}

interface InitiateResponse {
  processUrl?: string;
  fields?: Record<string, string>;
  amount?: string;
  error?: string;
  /** Set (with `quotes`) when the displayed price is no longer the server's current price. */
  code?: string;
  quotes?: VendorStandPriceQuote[] | null;
}

/**
 * Sentence telling the vendor the price changed after the page loaded. WORDING GAP: no approved
 * sentence exists yet, so this stays null and nothing is rendered; the refreshed row prices and
 * the aria-live total carry the change. Set it only to text Brad has approved. It renders in a
 * role="status" paragraph directly above the Total / Pay Now block.
 */
const PRICE_CHANGED_NOTICE: string | null = null;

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
}: VendorStandPaymentFormProps) {
  const hydrated = useHydrated();
  const [boothSize, setBoothSize] = useState<VendorStandBoothSizeValue>(initialBoothSize);
  const [quotes, setQuotes] = useState<VendorStandPriceQuote[] | null>(prices);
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
        body: JSON.stringify({
          token,
          boothSize,
          ...(selectedQuote ? { expectedAmountCents: selectedQuote.amountCents } : {}),
        }),
      });
      const body = (await res.json()) as InitiateResponse;
      if (res.status === 409 && body.code === VENDOR_STAND_PRICE_CHANGED_CODE) {
        // Never redirect on a price change: show the current amounts and let the vendor press
        // Pay Now again deliberately. Quotes the server could not price leave the page as is.
        if (body.quotes) setQuotes(body.quotes);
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
      <OzowSandboxTestModeBanner />
      <p className="font-sans text-[15px] text-ink">
        Stand payment for <strong>{businessName}</strong>.
      </p>

      <fieldset className="space-y-3">
        <legend className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">
          Stand size
        </legend>
        {VENDOR_STAND_BOOTH_SIZES.map((size) => {
          const quote = quoteFor(size);
          return (
          <label
            key={size}
            className="flex items-center gap-3 border border-rule bg-ivory px-4 py-3 font-sans text-[14px] text-ink"
          >
            <input
              type="radio"
              name="boothSize"
              value={size}
              checked={boothSize === size}
              disabled={!hydrated}
              onChange={() => setBoothSize(size)}
              className="outline-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]"
            />
            <span>{VENDOR_STAND_BOOTH_SIZE_LABELS[size]}</span>
            {quote ? (
              <span className="ml-auto text-right">
                <strong data-stand-price="" className="font-semibold tabular-nums">
                  {formatRand(quote.amount)}
                </strong>
                {quote.regularAmount !== null ? (
                  <span className="block font-sans text-[12px] text-muted">
                    {`Early-bird ${formatRand(quote.amount)}, then ${formatRand(quote.regularAmount)}`}
                  </span>
                ) : null}
              </span>
            ) : null}
          </label>
          );
        })}
      </fieldset>

      <div className="border border-rule bg-bone px-4 py-3 font-sans text-[13px] text-ink" role="note">
        {VENDOR_STAND_FORFEITURE_NOTICE}
      </div>

      {error && (
        <p
          className="flex items-start gap-2 rounded-sm border-2 border-[var(--status-error)] px-4 py-3 font-sans text-[14px] font-medium text-[var(--status-error)]"
          role="alert"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </p>
      )}

      <TicketingTestPayNotice />

      {priceChanged && PRICE_CHANGED_NOTICE ? (
        <p role="status" className="font-sans text-[14px] text-ink">
          {PRICE_CHANGED_NOTICE}
        </p>
      ) : null}

      <div data-catalogue-total="" className="nk-checkout-total">
        {selectedQuote ? (
          <p aria-live="polite" aria-atomic="true">
            Total <strong>{formatRand(selectedQuote.amount)}</strong>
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
