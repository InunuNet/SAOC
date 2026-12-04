'use client';

import { useState } from 'react';
import { CircleAlert } from 'lucide-react';

import { OzowSandboxTestModeBanner } from '@/components/tickets/OzowSandboxTestModeBanner';
import { PayfastRedirectForm } from '@/components/tickets/PayfastRedirectForm';
import { TicketingTestPayNotice } from '@/components/tickets/TicketingTestPayNotice';
import {
  VENDOR_STAND_BOOTH_SIZES,
  VENDOR_STAND_BOOTH_SIZE_LABELS,
  VENDOR_STAND_EARLY_BIRD_DISCOUNT_PERCENT,
  VENDOR_STAND_PER_STAND_RATE_ZAR_CENTS,
  type VendorStandBoothSizeValue,
} from '@/lib/vendor-stand-pricing';
import { VENDOR_STAND_FORFEITURE_NOTICE } from '@/lib/vendor-stand-forfeiture-notice';
import { useHydrated } from '@/lib/hooks/useHydrated';

interface VendorStandPaymentFormProps {
  token: string;
  businessName: string;
  /** Stand size the vendor registered for, decided server-side; the vendor can still change it. */
  initialBoothSize?: VendorStandBoothSizeValue;
}

interface InitiateResponse {
  processUrl?: string;
  fields?: Record<string, string>;
  amount?: string;
  error?: string;
}

/**
 * F29 (vendor-gated-registration-flow, M3) -- booth-size selector + forfeiture notice + pay
 * control. The selection OPENS on the stand size the vendor registered for (passed in by the
 * server page from the stored submission; Single Booth when it does not map), and the vendor
 * can change it. The charge follows the submitted selection only. The displayed price is read directly from lib/vendor-stand-pricing.ts's pure
 * constant, the SAME source of truth POST /api/vendors/stand-payment/initiate re-derives from
 * server-side -- never trusted for the actual charge, purely a UX preview.
 */
export function VendorStandPaymentForm({
  token,
  businessName,
  initialBoothSize = 1,
}: VendorStandPaymentFormProps) {
  const hydrated = useHydrated();
  const [boothSize, setBoothSize] = useState<VendorStandBoothSizeValue>(initialBoothSize);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [redirect, setRedirect] = useState<{ processUrl: string; fields: Record<string, string> } | null>(
    null,
  );

  // Both prices shown here, standard AND early-bird -- which one actually applies depends on
  // the active show's real cutoff date, which this client component has no access to (it's
  // resolved server-side from Sanity). This is purely a UX preview, computed from the two
  // confirmed pure constants; never trusted for the actual charge -- POST
  // /api/vendors/stand-payment/initiate re-derives amount + tier server-side independently,
  // including the "no active show configured" refusal, surfaced via `error` on submit.
  const standardCents = VENDOR_STAND_PER_STAND_RATE_ZAR_CENTS * boothSize;
  const earlyBirdCents = Math.round(
    (standardCents * (100 - VENDOR_STAND_EARLY_BIRD_DISCOUNT_PERCENT)) / 100,
  );

  async function handlePay() {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/vendors/stand-payment/initiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, boothSize }),
      });
      const body = (await res.json()) as InitiateResponse;
      if (!res.ok || !body.processUrl || !body.fields) {
        setError(body.error ?? 'Failed to start payment. Please try again.');
        return;
      }
      setRedirect({ processUrl: body.processUrl, fields: body.fields });
    } catch {
      setError('Failed to reach the server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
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
        {VENDOR_STAND_BOOTH_SIZES.map((size) => (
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
          </label>
        ))}
      </fieldset>

      <p className="font-sans text-[14px] text-ink">
        {`Price: R${(standardCents / 100).toFixed(2)} (R${(earlyBirdCents / 100).toFixed(2)} early-bird) — exact rate confirmed at payment.`}
      </p>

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

      <button
        type="submit"
        disabled={submitting || !hydrated}
        className="rounded-sm border border-rule bg-ivory px-4 py-2 font-sans text-[14px] font-medium text-ink transition-colors hover:bg-parchment disabled:cursor-not-allowed disabled:opacity-50 outline-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px]"
      >
        {submitting ? 'Starting payment…' : 'Pay Now'}
      </button>
    </form>
  );
}
