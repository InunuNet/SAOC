// The "Your total" order summary of the vendor registration form. Pure and client-safe. It
// delegates to priceVendorOrder, the function the stand-payment charge also runs, with the stand
// price taken from the quotes the server resolved (resolveVendorStandPrice); nothing here knows a
// price, so the total shown is the total charged.
import {
  priceVendorOrder,
  type VendorOrderLine,
  type VendorOrderLineKey,
} from './vendor-order-pricing';
import type { VendorRegisterFormState } from './vendor-register-form-payload';
import type { VendorStandPriceQuote } from './vendor-stand-price-quote';

export type { VendorOrderLine, VendorOrderLineKey };

export interface VendorOrderSummary {
  lines: VendorOrderLine[];
  /** Null until at least one line exists and every line is priced. */
  totalCents: number | null;
  unpricedLineKeys: VendorOrderLineKey[];
}

/** Number of stand spaces behind each stand-size radio value. */
export const STAND_COUNT_BY_SIZE_VALUE: Readonly<Record<string, 1 | 2 | 3>> = {
  single: 1,
  double: 2,
  triple: 3,
};

const CENTS_PER_RAND = 100;
const WHOLE_NUMBER_PATTERN = /^\d+$/;

/** A whole-number count from a text box; blank or anything else counts as none. */
function wholeCount(raw: string): number {
  const value = raw.trim();
  return WHOLE_NUMBER_PATTERN.test(value) ? Number(value) : 0;
}

export function buildVendorOrderSummary(
  state: Pick<VendorRegisterFormState, 'boothSize' | 'tableCount' | 'chairCount'>,
  standPrices: readonly VendorStandPriceQuote[] | null | undefined,
): VendorOrderSummary {
  const standCount = STAND_COUNT_BY_SIZE_VALUE[state.boothSize] ?? null;
  const quote = standCount === null ? null : (standPrices?.find((q) => q.size === standCount) ?? null);
  const { lines, totalCents } = priceVendorOrder({
    standCount,
    standUnitAmountCents: quote ? quote.amountCents : null,
    standRegularUnitAmountCents:
      quote && quote.regularAmount !== null ? Math.round(quote.regularAmount * CENTS_PER_RAND) : null,
    tableCount: wholeCount(state.tableCount),
    chairCount: wholeCount(state.chairCount),
  });
  return {
    lines,
    totalCents,
    unpricedLineKeys: lines.filter((line) => line.unitAmountCents === null).map((line) => line.key),
  };
}
