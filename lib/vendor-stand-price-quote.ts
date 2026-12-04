/**
 * What the vendor stand payment page shows per stand size. Every `amount` is
 * resolveVendorStandPrice()'s own answer for that size, the same function POST
 * /api/vendors/stand-payment/initiate charges from, so the displayed price and the charged
 * price cannot drift. Pure: `now` and `cutoffIso` come from the caller's trusted server-side
 * resolution, exactly as in the initiate route.
 */

// Relative, not '@/'-aliased: same constraint as lib/vendor-stand-pricing.ts (check scripts
// import these modules outside Next.js's alias resolution).
import {
  VENDOR_STAND_BOOTH_SIZES,
  resolveVendorStandPrice,
  vendorStandRegularAmount,
  type VendorStandBoothSizeValue,
} from './vendor-stand-pricing';

export interface VendorStandPriceQuote {
  size: VendorStandBoothSizeValue;
  /** Rand the server will charge today for this size. */
  amount: number;
  /** Regular rand price, present only while the early-bird rate is the one that applies. */
  regularAmount: number | null;
}

/** Null when any size cannot be priced (e.g. no active show), so no price is ever guessed. */
export function buildVendorStandPriceQuotes(
  now: Date,
  cutoffIso: string | null,
): VendorStandPriceQuote[] | null {
  const quotes: VendorStandPriceQuote[] = [];
  for (const size of VENDOR_STAND_BOOTH_SIZES) {
    const resolution = resolveVendorStandPrice(size, now, cutoffIso);
    if (!resolution.ok) return null;
    quotes.push({
      size,
      amount: resolution.amount,
      regularAmount: resolution.tier === 'earlyBird' ? vendorStandRegularAmount(size) : null,
    });
  }
  return quotes;
}
