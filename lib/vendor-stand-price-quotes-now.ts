import {
  deriveVendorStandEarlyBirdCutoffIso,
} from '@/lib/vendor-stand-pricing';
import {
  buildVendorStandPriceQuotes,
  type VendorStandPriceQuote,
} from '@/lib/vendor-stand-price-quote';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

/**
 * Per-size stand prices for `now`, from the same derivation as the initiate route: the active
 * show's start date gives the early-bird cutoff, and resolveVendorStandPrice prices each size.
 * Shared by the stand payment page and the vendor registration page so both show the figures
 * the server would charge. Null when the prices cannot be resolved.
 */
export async function resolveVendorStandPriceQuotes(
  now: Date,
): Promise<VendorStandPriceQuote[] | null> {
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  const showWindow = lookupShowWindow(NATIONAL_SHOW_ID);
  const cutoffIso = showWindow ? deriveVendorStandEarlyBirdCutoffIso(showWindow.startDate) : null;
  return buildVendorStandPriceQuotes(now, cutoffIso);
}
