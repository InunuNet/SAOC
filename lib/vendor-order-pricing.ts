// The one vendor order pricing function. Pure and client-safe: the registration form's live
// "Your total" and the stand-payment charge both run priceVendorOrder with these constants, so the
// total the vendor sees is the total Ozow charges. Integer cents throughout.
//
// Relative imports, not '@/': the check scripts load this module outside Next.js alias resolution.
import { VENDOR_STAND_BOOTH_SIZE_LABELS, type VendorStandBoothSizeValue } from './vendor-stand-pricing';

// Lee-Ann's vendor form, 9 Dec 2026, line 86: R400 per table and R80 per chair, for the 5 days.
export const VENDOR_TABLE_PRICE_ZAR_CENTS = 40000;
export const VENDOR_CHAIR_PRICE_ZAR_CENTS = 8000;
// Engineering ceiling, not a Council figure (open question 3 of the round 1 spec).
export const VENDOR_EXTRA_ITEM_MAX_COUNT = 50;

export type VendorOrderLineKey = 'stand' | 'tables' | 'chairs';

export interface VendorOrderLine {
  key: VendorOrderLineKey;
  label: string;
  quantity: number;
  /** Null when no rate is known, so no figure is ever guessed. */
  unitAmountCents: number | null;
  lineAmountCents: number | null;
  /** Regular price in cents, only while an early-bird rate applies to a stand line. */
  regularUnitAmountCents: number | null;
}

export interface VendorOrderPricingInput {
  /** Number of stand spaces (1, 2 or 3); null when no stand is chosen. */
  standCount: VendorStandBoothSizeValue | null;
  /** Server-resolved stand price in cents; null when it could not be resolved. */
  standUnitAmountCents: number | null;
  standRegularUnitAmountCents?: number | null;
  /** Whole numbers, 0 or more; zero gives no line. */
  tableCount: number;
  chairCount: number;
}

export interface VendorOrderPricing {
  lines: VendorOrderLine[];
  /** Sum of the line amounts; null when there is no line or any line is unpriced. */
  totalCents: number | null;
}

function extraLine(
  key: 'tables' | 'chairs',
  label: string,
  quantity: number,
  unitAmountCents: number,
): VendorOrderLine | null {
  if (quantity <= 0) return null;
  return {
    key,
    label,
    quantity,
    unitAmountCents,
    lineAmountCents: unitAmountCents * quantity,
    regularUnitAmountCents: null,
  };
}

export function priceVendorOrder(input: VendorOrderPricingInput): VendorOrderPricing {
  const lines: VendorOrderLine[] = [];
  if (input.standCount !== null) {
    lines.push({
      key: 'stand',
      label: VENDOR_STAND_BOOTH_SIZE_LABELS[input.standCount],
      quantity: 1,
      unitAmountCents: input.standUnitAmountCents,
      lineAmountCents: input.standUnitAmountCents,
      regularUnitAmountCents: input.standRegularUnitAmountCents ?? null,
    });
  }
  for (const line of [
    extraLine('tables', 'Tables', input.tableCount, VENDOR_TABLE_PRICE_ZAR_CENTS),
    extraLine('chairs', 'Chairs', input.chairCount, VENDOR_CHAIR_PRICE_ZAR_CENTS),
  ]) {
    if (line) lines.push(line);
  }

  let totalCents: number | null = 0;
  for (const line of lines) {
    totalCents = totalCents === null || line.lineAmountCents === null ? null : totalCents + line.lineAmountCents;
  }
  return { lines, totalCents: lines.length === 0 ? null : totalCents };
}
