import { resolveEffectivePrice } from '../../lib/checkout-reservation';
import { filterPubliclyListableTicketTypes } from '../../lib/demo-ticket-type';

interface AdmissionPriceFields {
  name: string;
  price: number;
  regularPrice?: number | null;
  earlyBirdCutoff?: string | null;
  demo?: boolean | null;
}

export interface CheapestAdmission<T extends AdmissionPriceFields> {
  type: T;
  /** The price checkout would charge right now (early-bird aware). */
  price: number;
}

/**
 * The publicly listable admission product with the lowest price checkout would accept `now`,
 * or null when there is none (products with no effective price are excluded). The hub's "{title} from R{min}" anchor and the tickets page's
 * own price block both read this, so the two can never disagree about the cheapest ticket.
 */
export function cheapestAdmission<T extends AdmissionPriceFields>(
  types: T[],
  now: Date
): CheapestAdmission<T> | null {
  let best: CheapestAdmission<T> | null = null;
  for (const type of filterPubliclyListableTicketTypes(types)) {
    const price = resolveEffectivePrice({
      price: type.price,
      regularPrice: type.regularPrice ?? null,
      earlyBirdCutoff: type.earlyBirdCutoff ?? null,
      now,
    });
    // A closed early bird with no regular price has no effective price: checkout refuses it
    // (409), so it is never advertised at its expired price.
    if (price === null) continue;
    if (best === null || price < best.price) best = { type, price };
  }
  return best;
}

const THOUSANDS_GROUP = /\B(?=(\d{3})+(?!\d))/g;

/**
 * Whole rand where the price is whole ("R120"), cents otherwise ("R120.50"), with a comma
 * thousands separator ("R7,620", "R7,620.50"). Display only, never used for stored amounts.
 */
export function formatRand(price: number): string {
  return Number.isInteger(price) ? groupRand(String(price)) : groupRand(price.toFixed(2));
}

/** Always two decimals ("R1,500.00"), for places that show exact amounts such as the admin. */
export function formatRandWithCents(price: number): string {
  return groupRand(price.toFixed(2));
}

function groupRand(fixed: string): string {
  const [whole, cents] = fixed.split('.');
  const grouped = whole.replace(THOUSANDS_GROUP, ',');
  return cents === undefined ? `R${grouped}` : `R${grouped}.${cents}`;
}
