/**
 * What the vendor stand payment page shows per stand size. Every `amount` is
 * resolveVendorStandPrice()'s own answer for that size, the same function POST
 * /api/vendors/stand-payment/initiate charges from, so the displayed price and the charged
 * price cannot drift. Pure: `now` and `cutoffIso` come from the caller's trusted server-side
 * resolution, exactly as in the initiate route.
 *
 * `amountCents` is the same figure in integer cents. The form sends it back with Pay Now as
 * `expectedAmountCents`, and the initiate route refuses (without any write) when the price it
 * computes at POST time differs, so a vendor is never charged an amount other than the one shown.
 */

// Relative, not '@/'-aliased: same constraint as lib/vendor-stand-pricing.ts (check scripts
// import these modules outside Next.js's alias resolution).
import {
  VENDOR_STAND_BOOTH_SIZES,
  resolveVendorStandPrice,
  vendorStandRegularAmount,
  type VendorStandBoothSizeValue,
} from './vendor-stand-pricing';

/** Machine code of the initiate route's refusal when the displayed price is not the current one. */
export const VENDOR_STAND_PRICE_CHANGED_CODE = 'stand-price-changed';

export interface VendorStandPriceQuote {
  size: VendorStandBoothSizeValue;
  /** Rand the server will charge today for this size. */
  amount: number;
  /** `amount` in integer cents: what the form echoes back as `expectedAmountCents`. */
  amountCents: number;
  /** Regular rand price, present only while the early-bird rate is the one that applies. */
  regularAmount: number | null;
}

const CENTS_PER_RAND = 100;

/** Rand (as resolveVendorStandPrice returns it, cents / 100) to exact integer cents. */
export function vendorStandAmountToCents(amountRand: number): number {
  return Math.round(amountRand * CENTS_PER_RAND);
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
      amountCents: vendorStandAmountToCents(resolution.amount),
      regularAmount: resolution.tier === 'earlyBird' ? vendorStandRegularAmount(size) : null,
    });
  }
  return quotes;
}
