// The "Your total" order summary of the vendor registration form. Pure and client-safe. Every
// stand amount comes from the quotes the server resolved (resolveVendorStandPrice, the same
// function the stand-payment route charges from); nothing here knows a price. Tables and chairs
// have no approved rate anywhere, so they are listed with their quantity and no amount.
import type { VendorRegisterFormState } from './vendor-register-form-payload';
import type { VendorStandPriceQuote } from './vendor-stand-price-quote';
import { VENDOR_STAND_BOOTH_SIZE_LABELS } from './vendor-stand-pricing';

export type VendorOrderLineKey = 'stand' | 'tables' | 'chairs';

export interface VendorOrderLine {
  key: VendorOrderLineKey;
  label: string;
  quantity: number;
  /** Null when no rate is known, so no figure is ever guessed. */
  unitAmountCents: number | null;
  lineAmountCents: number | null;
  /** Regular price in cents, only while the early-bird rate applies to a stand line. */
  regularUnitAmountCents: number | null;
}

export interface VendorOrderSummary {
  lines: VendorOrderLine[];
  /** Null until a stand is chosen and priced: the stand is the only priced item. */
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

function positiveWholeNumber(raw: string): number | null {
  const value = raw.trim();
  if (!WHOLE_NUMBER_PATTERN.test(value)) return null;
  const parsed = Number(value);
  return parsed > 0 ? parsed : null;
}

function standLine(
  boothSize: string,
  standPrices: readonly VendorStandPriceQuote[] | null | undefined,
): VendorOrderLine | null {
  const standCount = STAND_COUNT_BY_SIZE_VALUE[boothSize];
  if (standCount === undefined) return null;
  const quote = standPrices?.find((q) => q.size === standCount) ?? null;
  return {
    key: 'stand',
    label: VENDOR_STAND_BOOTH_SIZE_LABELS[standCount],
    quantity: 1,
    unitAmountCents: quote ? quote.amountCents : null,
    lineAmountCents: quote ? quote.amountCents : null,
    regularUnitAmountCents:
      quote && quote.regularAmount !== null
        ? Math.round(quote.regularAmount * CENTS_PER_RAND)
        : null,
  };
}

function unpricedLine(key: 'tables' | 'chairs', label: string, raw: string): VendorOrderLine | null {
  const quantity = positiveWholeNumber(raw);
  if (quantity === null) return null;
  return {
    key,
    label,
    quantity,
    unitAmountCents: null,
    lineAmountCents: null,
    regularUnitAmountCents: null,
  };
}

export function buildVendorOrderSummary(
  state: Pick<VendorRegisterFormState, 'boothSize' | 'tableCount' | 'chairCount'>,
  standPrices: readonly VendorStandPriceQuote[] | null | undefined,
): VendorOrderSummary {
  const lines = [
    standLine(state.boothSize, standPrices),
    unpricedLine('tables', 'Tables', state.tableCount),
    unpricedLine('chairs', 'Chairs', state.chairCount),
  ].filter((line): line is VendorOrderLine => line !== null);

  const stand = lines.find((line) => line.key === 'stand');
  return {
    lines,
    totalCents: stand?.lineAmountCents ?? null,
    unpricedLineKeys: lines.filter((line) => line.unitAmountCents === null).map((line) => line.key),
  };
}
