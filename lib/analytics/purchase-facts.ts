// Pure builder for the purchase lines the ticket confirmation page hands to <PurchaseEvent>. It takes
// only ticket types and amounts, never a name, email or reference, so nothing here can leak PII.

export interface PurchaseLine {
  quantity: number;
  price: number;
}

// One purchase line per ticket type and per distinct unit price. Grouping by the exact position
// amount keeps every price a real 2-decimal rand figure (a mixed-price type used to be averaged into
// a number like 33.333.. that failed the money rule and silently dropped the whole event), and the
// lines still add up to the order total.
export function ticketPurchaseLines(
  positions: readonly { ticketType: string; amount: number }[],
): PurchaseLine[] {
  const lines = new Map<string, PurchaseLine>();
  for (const position of positions) {
    const key = `${position.ticketType}\u0000${position.amount}`;
    const line = lines.get(key) ?? { quantity: 0, price: position.amount };
    line.quantity += 1;
    lines.set(key, line);
  }
  return [...lines.values()];
}
