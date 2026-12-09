'use client';

import { ChevronDown } from 'lucide-react';
import { useRef, type FocusEvent } from 'react';

import { formatRand } from '@/components/nos/cheapest-admission';
import type { VendorOrderLine, VendorOrderSummary as Summary } from '@/lib/vendor-order-summary';

// The live "Your total". Every amount is rendered from the summary built from the server's
// quotes; a missing rate reads "Rate to be confirmed", never a guessed figure.
const CENTS_PER_RAND = 100;
const NO_TOTAL = '—';
const UNPRICED_NOTE =
  'A charge applies for tables and chairs; the rate is to be confirmed by the Show Organising Committee.';

export const ORDER_SUMMARY_PAYMENT_NOTE =
  'You pay for your stand on the payment page once your registration has been reviewed.';

function rand(cents: number): string {
  return formatRand(cents / CENTS_PER_RAND);
}

function totalText(summary: Summary): string {
  return summary.totalCents === null ? NO_TOTAL : rand(summary.totalCents);
}

function hasUnpricedExtras(summary: Summary): boolean {
  return summary.unpricedLineKeys.some((key) => key !== 'stand');
}

function LineItem({ line }: { line: VendorOrderLine }) {
  const earlyBird =
    line.unitAmountCents !== null && line.regularUnitAmountCents !== null
      ? `Early-bird ${rand(line.unitAmountCents)}, then ${rand(line.regularUnitAmountCents)}`
      : null;
  return (
    <li
      data-line={line.key}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-1 font-sans text-[15px] text-ink"
    >
      <span>
        {line.label}
        {line.key === 'stand' ? '' : ` × ${line.quantity}`}
      </span>
      <span className="text-right whitespace-nowrap">
        {line.lineAmountCents === null ? (
          <span className="text-muted">Rate to be confirmed</span>
        ) : (
          <>
            <strong className="font-semibold tabular-nums">{rand(line.lineAmountCents)}</strong>
            {earlyBird ? <span className="block text-[12px] text-muted">{earlyBird}</span> : null}
          </>
        )}
      </span>
    </li>
  );
}

function Lines({ summary }: { summary: Summary }) {
  if (summary.lines.length === 0) return null;
  return (
    <ul data-vendor-order-summary-lines="" className="space-y-2">
      {summary.lines.map((line) => (
        <LineItem key={line.key} line={line} />
      ))}
    </ul>
  );
}

/** Step 4: the full summary above the terms checkbox and Submit. */
export function VendorOrderSummaryFull({ summary }: { summary: Summary }) {
  return (
    <section data-vendor-order-summary="" className="space-y-3 border border-rule bg-parchment p-5">
      <h3 className="font-serif font-normal text-[20px] text-ink">Order summary</h3>
      <Lines summary={summary} />
      {hasUnpricedExtras(summary) ? (
        <p className="font-sans text-[13px] leading-relaxed text-ink/70">{UNPRICED_NOTE}</p>
      ) : null}
      <p className="flex items-baseline justify-between gap-4 border-t border-rule pt-3 font-sans text-[16px] font-semibold text-ink">
        <span>Your total</span>
        <span aria-live="polite" className="tabular-nums">
          {totalText(summary)}
        </span>
      </p>
      <p className="font-sans text-[13px] leading-relaxed text-ink/70">
        {ORDER_SUMMARY_PAYMENT_NOTE}
      </p>
    </section>
  );
}

/** Steps 1 to 3: a sticky, collapsible bar that keeps the running total in view. */
export function VendorOrderSummaryBar({ summary }: { summary: Summary }) {
  const barRef = useRef<HTMLDetailsElement>(null);

  // Focus moving out of the open bar (into a field, say) closes it, so it never covers the field.
  function handleBlur(e: FocusEvent<HTMLDetailsElement>) {
    const bar = barRef.current;
    if (!bar || !bar.open) return;
    // A focus event's relatedTarget is a Node (or null) in every browser; the DOM lib types it
    // as the wider EventTarget.
    if (bar.contains(e.relatedTarget as Node | null)) return;
    bar.open = false;
  }

  return (
    <details
      ref={barRef}
      onBlur={handleBlur}
      data-vendor-order-summary-bar=""
      className="group sticky bottom-0 z-10 border border-rule bg-parchment p-3"
    >
      <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-4 font-sans text-[15px] font-semibold text-ink">
        <span>Your total</span>
        <span className="flex items-center gap-2">
          <span aria-live="polite" className="tabular-nums">
            {totalText(summary)}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-5 shrink-0 transition-transform motion-reduce:transition-none group-open:rotate-180"
          />
        </span>
      </summary>
      <div className="max-h-[40vh] space-y-3 overflow-y-auto pt-3">
        <Lines summary={summary} />
        {hasUnpricedExtras(summary) ? (
          <p className="font-sans text-[13px] leading-relaxed text-ink/70">{UNPRICED_NOTE}</p>
        ) : null}
      </div>
    </details>
  );
}
