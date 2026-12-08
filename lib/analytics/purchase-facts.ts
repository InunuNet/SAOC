// Pure builders for the purchase facts the confirmation pages hand to <PurchaseEvent>. They take only
// ids, amounts and the paid and test flags, never a name, email or reference, so nothing here can leak PII.
import { purchaseDedupeKey } from '@/lib/analytics/purchase-key';
import { envOfPaymentRecord } from '@/lib/deploy-env';

export interface PurchaseLine {
  quantity: number;
  price: number;
}

export interface PurchaseFactsInput {
  total: number;
  items: readonly PurchaseLine[];
  paid: boolean;
  realness: 'real' | 'test' | 'unknown';
  testMode: boolean;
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

export interface StandOrderFacts {
  // The vendorStandOrders document id (the vendor submission id). Only ever hashed.
  orderId: string;
  status: unknown;
  amount: unknown;
  issuedInTestMode: unknown;
}

// The four fields of a raw vendorStandOrders document the purchase event needs; nothing else is copied.
export function standOrderFactsOf(orderId: string, data: Record<string, unknown>): StandOrderFacts {
  return {
    orderId,
    status: data.status,
    amount: data.amount,
    issuedInTestMode: data.issuedInTestMode,
  };
}

// A paid stand order becomes one purchase of one stand at the amount paid. Anything that is not
// exactly paid, or whose stamp is not exactly live, comes out as a fact set purchaseAllowed refuses.
export function standPurchaseFacts(
  order: StandOrderFacts,
): { facts: PurchaseFactsInput; dedupeKey: string } | null {
  const amount = order.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  const live = envOfPaymentRecord(order.issuedInTestMode) === 'live';
  return {
    facts: {
      total: amount,
      items: [{ quantity: 1, price: amount }],
      paid: order.status === 'paid',
      realness: live ? 'real' : 'test',
      testMode: !live,
    },
    dedupeKey: purchaseDedupeKey(order.orderId),
  };
}
