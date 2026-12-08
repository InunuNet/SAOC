// Pure builder for the purchase lines the ticket confirmation page hands to <PurchaseEvent>. It takes
// only ticket types and amounts, never a name, email or reference, so nothing here can leak PII.
import { MAX_ITEMS } from '@/lib/analytics/sanitise';

export interface PurchaseLine {
  quantity: number;
  price: number;
}

interface CentLine {
  quantity: number;
  priceCents: number;
}

const CENTS_PER_RAND = 100;
const toCents = (rand: number): number => Math.round(rand * CENTS_PER_RAND);
const lineTotal = (line: CentLine): number => line.quantity * line.priceCents;

// Lines for one purchase event. Always at most MAX_ITEMS lines, every price a real 2-decimal rand
// figure, and sum(price x quantity) equals the order total to the cent. Narrowing steps, each taken
// only when the previous result still has more than MAX_ITEMS lines:
//  1. one line per ticket type and exact unit price (a single-price order is exactly one line per type);
//  2. one line per ticket type, a mixed-price type becoming quantity 1 at that type's total;
//  3. the two smallest lines merged into one quantity-1 line at their combined total, until it fits.
// A per-type average (33.333..) is never used: it fails the money rule and drops the whole event.
export function ticketPurchaseLines(
  positions: readonly { ticketType: string; amount: number }[],
): PurchaseLine[] {
  const byPrice = new Map<string, CentLine>();
  const byType = new Map<string, CentLine[]>();
  for (const position of positions) {
    const priceCents = toCents(position.amount);
    const key = `${position.ticketType}\u0000${priceCents}`;
    let line = byPrice.get(key);
    if (!line) {
      line = { quantity: 0, priceCents };
      byPrice.set(key, line);
      byType.set(position.ticketType, [...(byType.get(position.ticketType) ?? []), line]);
    }
    line.quantity += 1;
  }

  let lines = [...byPrice.values()];
  if (lines.length > MAX_ITEMS) {
    lines = [...byType.values()].map((typeLines) =>
      typeLines.length === 1
        ? typeLines[0]
        : { quantity: 1, priceCents: typeLines.reduce((sum, line) => sum + lineTotal(line), 0) },
    );
  }
  while (lines.length > MAX_ITEMS) {
    lines = [...lines].sort((a, b) => lineTotal(a) - lineTotal(b));
    const [smallest, next, ...rest] = lines;
    lines = [...rest, { quantity: 1, priceCents: lineTotal(smallest) + lineTotal(next) }];
  }
  return lines.map((line) => ({ quantity: line.quantity, price: line.priceCents / CENTS_PER_RAND }));
}
