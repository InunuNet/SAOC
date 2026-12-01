/**
 * A payment notification that arrives for an order which is already paid. Ozow does not stop
 * a second payment under the same merchant reference (lib/payments/ozow.ts), so a buyer who
 * re-posts the hand-off form, or pays in two tabs, is charged twice and nothing else would
 * record it. The notification handler still acknowledges (so the gateway stops retrying) but
 * logs this warning so an operator can refund.
 *
 * Ids only: order id and the two gateway payment ids. No buyer details, no secrets, and not the
 * booking reference (it doubles as a door code).
 */
export interface DuplicatePaymentWarning {
  provider: string;
  orderId: string;
  /** The payment id the order was settled with; null when none was stored. */
  settledPaymentId: string | null;
  /** The payment id on this notification; null when the gateway sent none. */
  notificationPaymentId: string | null;
  /** true: both ids are known and differ, so a second payment is certain. false: an id is
   *  missing, so it may be a plain redelivery of the first payment. */
  distinctPayment: boolean;
  /** The gateway's own status word for this notification (e.g. Complete). */
  rawStatus: string | null;
}

export function describeDuplicatePayment(input: {
  /** Its mapStatus is applied here: only a 'paid' notification means money moved. A Cancelled,
   *  Abandoned, Error or pending second attempt carries a new payment id but takes no money. */
  paymentProvider: { id: string; mapStatus: (rawStatus: string | null) => string };
  orderStatus: string;
  orderId: string;
  settledPaymentId: string | null;
  notificationPaymentId: string | null;
  rawStatus: string | null;
}): DuplicatePaymentWarning | null {
  if (input.orderStatus !== 'paid') return null;
  if (input.paymentProvider.mapStatus(input.rawStatus) !== 'paid') return null;
  const { settledPaymentId, notificationPaymentId } = input;
  // The same payment id again is the gateway redelivering the first payment: not a duplicate.
  if (settledPaymentId !== null && settledPaymentId === notificationPaymentId) return null;
  return {
    provider: input.paymentProvider.id,
    orderId: input.orderId,
    settledPaymentId,
    notificationPaymentId,
    distinctPayment: settledPaymentId !== null && notificationPaymentId !== null,
    rawStatus: input.rawStatus,
  };
}
