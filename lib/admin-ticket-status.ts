/**
 * The status an admin sees for a ticket, derived from stored data only. No status is ever written
 * for a dead hold (lib/data/tickets.ts: lazy expiry, no sweeper; lib/orders.ts records the gateway
 * verdict without touching `status`, so a late Complete can still settle the order).
 * Pure module: safe to import from both server code and the client table.
 */

/** The stored status, except that a dead hold becomes 'not-paid'. */
export type TicketDisplayState = string;

export const NOT_PAID_STATE = 'not-paid';

export interface TicketDisplayStatus {
  /** Filter bucket and pill tone key. */
  state: TicketDisplayState;
  /** Printed pill text. */
  label: string;
  /** Why a hold is dead (e.g. "Cancelled at Ozow"); null when there is nothing to explain. */
  reason: string | null;
}

export interface TicketDisplayInput {
  status: string;
  /** The order's recorded gateway verdict, or null/undefined when none. */
  gatewayReportedStatus?: string | null;
  /** The order's gateway id (e.g. "ozow"), used only to word the reason. */
  gateway?: string | null;
  /** Hold expiry as epoch milliseconds, or null/undefined when none is stored. */
  expiresAtMs?: number | null;
}

export const NOT_PAID_LABEL = 'Not paid';
export const EXPIRED_LABEL = 'Expired (not paid)';

const VERDICT_WORDS: Readonly<Record<string, string>> = {
  cancelled: 'Cancelled',
  failed: 'Failed',
  abandoned: 'Abandoned',
};

const GATEWAY_NAMES: Readonly<Record<string, string>> = {
  ozow: 'Ozow',
  payfast: 'PayFast',
};

function verdictReason(verdict: string, gateway: string | null | undefined): string {
  const word = VERDICT_WORDS[verdict] ?? verdict;
  const name = gateway ? (GATEWAY_NAMES[gateway.toLowerCase()] ?? gateway) : null;
  return name ? `${word} at ${name}` : word;
}

export function deriveTicketDisplayStatus(
  input: TicketDisplayInput,
  nowMs: number,
): TicketDisplayStatus {
  if (input.status !== 'reserved') {
    return { state: input.status, label: input.status, reason: null };
  }
  const verdict = input.gatewayReportedStatus;
  if (verdict && verdict in VERDICT_WORDS) {
    return {
      state: NOT_PAID_STATE,
      label: NOT_PAID_LABEL,
      reason: verdictReason(verdict, input.gateway),
    };
  }
  // A hold with no stored expiry still counts as live (fails closed, like the seat count).
  if (typeof input.expiresAtMs === 'number' && input.expiresAtMs <= nowMs) {
    return { state: NOT_PAID_STATE, label: EXPIRED_LABEL, reason: null };
  }
  return { state: 'reserved', label: 'reserved', reason: null };
}
