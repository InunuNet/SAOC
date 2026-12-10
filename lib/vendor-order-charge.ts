// What the stand-payment initiate route charges, and what the payment page shows. Pure and
// server-side: size and counts come from the STORED submission, never from the request. The stand
// is priced by resolveVendorStandPrice (the only stand price function), the rest by
// priceVendorOrder, the same function the registration form's total runs.
//
// Relative imports, not '@/': the check scripts load this module outside Next.js alias resolution.
import {
  VENDOR_EXTRA_ITEM_MAX_COUNT,
  priceVendorOrder,
  type VendorOrderLine,
} from './vendor-order-pricing';
import { VENDOR_SIZELESS_EXTRAS_CAPS } from './vendor-stand-extras-caps';
import { vendorStandAmountToCents } from './vendor-stand-price-quote';
import { registeredBoothCount } from './vendor-stand-paid-size';
import {
  VENDOR_STAND_BOOTH_SIZES,
  resolveVendorStandPrice,
  type VendorStandBoothSizeValue,
  type VendorStandPricingTier,
} from './vendor-stand-pricing';

const CENTS_PER_RAND = 100;

export interface VendorOrderChargeInput {
  /** The stored vendorSubmissions document data. */
  submission: Record<string, unknown>;
  /** The initiate body's boothSize; used only when the stored record has no resolvable size. */
  requestedBoothSize: unknown;
  now: Date;
  cutoffIso: string | null;
}

export type VendorOrderChargeResult =
  | {
      ok: true;
      boothSize: VendorStandBoothSizeValue;
      sizeSource: 'registered' | 'requested';
      tableCount: number;
      chairCount: number;
      lines: VendorOrderLine[];
      totalCents: number;
      /** The order total in rand, the figure the gateway is asked for. */
      amount: number;
      tier: VendorStandPricingTier;
    }
  | { ok: false; reason: 'size-required' | 'order-invalid' | 'not-configured' };

function asBoothSize(value: unknown): VendorStandBoothSizeValue | null {
  return VENDOR_STAND_BOOTH_SIZES.find((size) => size === value) ?? null;
}

/**
 * A stored count: absent means 0; anything but a whole number from 0 to the ceiling is invalid.
 * A record with a registered size is charged as stored, up to the old engineering ceiling, so no
 * order saved before the per-size caps is refused. New registrations are held to the per-size
 * caps when they are submitted (lib/vendor-stand-extras-caps.ts). A record with no stored size
 * uses the Triple caps.
 */
function storedCount(value: unknown, ceiling: number): number | null {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value >= 0 && value <= ceiling ? value : null;
}

export function resolveVendorOrderCharge(input: VendorOrderChargeInput): VendorOrderChargeResult {
  const registered = asBoothSize(registeredBoothCount(input.submission));
  const requested = registered === null ? asBoothSize(input.requestedBoothSize) : null;
  const boothSize = registered ?? requested;

  // Counts are judged first: an unchargeable stored order is refused whether or not a size is
  // known, so a sizeless record with bad counts never shows a Pay Now it could not honour.
  const sized = registered !== null;
  const tableCount = storedCount(
    input.submission.tableCount,
    sized ? VENDOR_EXTRA_ITEM_MAX_COUNT : VENDOR_SIZELESS_EXTRAS_CAPS.tables,
  );
  const chairCount = storedCount(
    input.submission.chairCount,
    sized ? VENDOR_EXTRA_ITEM_MAX_COUNT : VENDOR_SIZELESS_EXTRAS_CAPS.chairs,
  );
  if (tableCount === null || chairCount === null) return { ok: false, reason: 'order-invalid' };
  if (boothSize === null) return { ok: false, reason: 'size-required' };

  const stand = resolveVendorStandPrice(boothSize, input.now, input.cutoffIso);
  if (!stand.ok) return { ok: false, reason: 'not-configured' };

  const { lines, totalCents } = priceVendorOrder({
    standCount: boothSize,
    standUnitAmountCents: vendorStandAmountToCents(stand.amount),
    tableCount,
    chairCount,
  });
  if (totalCents === null) return { ok: false, reason: 'order-invalid' };

  return {
    ok: true,
    boothSize,
    sizeSource: registered === null ? 'requested' : 'registered',
    tableCount,
    chairCount,
    lines,
    totalCents,
    amount: totalCents / CENTS_PER_RAND,
    tier: stand.tier,
  };
}

export interface VendorOrderForSize {
  lines: VendorOrderLine[];
  totalCents: number;
}

/**
 * For a record with no stored size: the whole order (stand plus the stored tables and chairs) for
 * each size the vendor may choose, priced by the same function the server charges from. Null when
 * the record has a size, or the order cannot be charged.
 */
export function resolveVendorOrdersBySize(
  input: Omit<VendorOrderChargeInput, 'requestedBoothSize'>,
): Record<VendorStandBoothSizeValue, VendorOrderForSize> | null {
  const orders = {} as Record<VendorStandBoothSizeValue, VendorOrderForSize>;
  for (const size of VENDOR_STAND_BOOTH_SIZES) {
    const charge = resolveVendorOrderCharge({ ...input, requestedBoothSize: size });
    if (!charge.ok || charge.sizeSource !== 'requested') return null;
    orders[size] = { lines: charge.lines, totalCents: charge.totalCents };
  }
  return orders;
}
