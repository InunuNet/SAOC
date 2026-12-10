import { formatRand } from '@/components/nos/cheapest-admission';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';

/**
 * One size option's price, formatted exactly as the stand payment page shows it: the amount the
 * server will charge today, plus the early-bird line while the early-bird rate applies.
 */
export function VendorStandPriceTag({ quote }: { quote: VendorStandPriceQuote }) {
  return (
    <span className="text-left">
      <strong data-stand-price="" className="font-semibold tabular-nums">
        {formatRand(quote.amount)}
      </strong>
      {quote.regularAmount !== null ? (
        <span className="block font-sans text-[12px] text-muted">
          {`Early-bird ${formatRand(quote.amount)}, then ${formatRand(quote.regularAmount)}`}
        </span>
      ) : null}
    </span>
  );
}
