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
