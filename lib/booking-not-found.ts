const CONFIRMED_TICKET_STATUSES: ReadonlySet<string> = new Set(['paid', 'checked-in']);

/**
 * The confirmation page's "booking not found" decision, once it already knows no confirmed order
 * matches the reference. No ticket status means no booking. A paid or checked-in ticket whose
 * reference matches no order (a ticket other than the order's first, or a comp) can never become a
 * confirmed order by polling, so it is not found too; only a pending status is worth polling for.
 */
export function isBookingNotFoundForStatus(status: string | null): boolean {
  return status === null || CONFIRMED_TICKET_STATUSES.has(status);
}

export type MissingOrderOutcome<Order> =
  | { kind: 'order'; order: Order }
  | { kind: 'not-found' }
  | { kind: 'poll' };

/**
 * What to show when the (possibly cached) order lookup found nothing. A paid ticket seen after a
 * null order read can be a settlement that committed in between, so the order is read once more
 * through `readOrderFresh` (uncached) before the buyer is told the booking is not found.
 */
export async function resolveMissingOrder<Order>(
  status: string | null,
  readOrderFresh: () => Promise<Order | null>
): Promise<MissingOrderOutcome<Order>> {
  if (!isBookingNotFoundForStatus(status)) return { kind: 'poll' };
  if (status !== null) {
    const order = await readOrderFresh();
    if (order) return { kind: 'order', order };
  }
  return { kind: 'not-found' };
}
