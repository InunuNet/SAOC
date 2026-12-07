/**
 * live-beta-split F4 -- the ONE decision a stand-payment initiate makes about the stand order
 * that already exists (or does not) for the vendor submission.
 *
 * Pure: (payment mode of the request, the stored order or none, now) in, one outcome out. The
 * route calls it inside its transaction on the document it read there; the early check before
 * the transaction calls the same function and answers with the identical response, so the two
 * can never disagree.
 *
 * Whose order is it? The stamp is read only through envOfPaymentRecord (missing = beta; false =
 * live; true = beta; anything else = malformed = unknown).
 *
 *   mode live     : stamp live -> own;  stamp beta -> absent (a vendor who paid in sandbox pays
 *                   for real: the live write replaces the document); stamp unknown -> not-yours
 *   mode sandbox  : stamp beta -> own;  stamp live -> not-yours (never overwritten, never
 *                   described); stamp unknown -> not-yours
 *
 * 'not-yours' is the same refusal whatever the order's status: nothing is written and nothing
 * about the other environment's order (paid or not) is revealed.
 */
import { envOfPaymentRecord, type GatewayMode } from '@/lib/deploy-env';
import { isPendingPaymentHoldActive } from '@/lib/payments/pending-hold';

export type StandOrderOutcome =
  | 'none' // no order: create
  | 'absent' // a sandbox order seen from live: treated as not there, replaced
  | 'own-paid' // refuse: already paid (own environment only)
  | 'own-pending-hold' // refuse: a gateway-pending attempt is inside its hold window
  | 'own-replaceable' // own order, open or failed or hold expired: overwrite
  | 'not-yours'; // foreign or malformed stamp: generic refusal, nothing written

export interface StoredStandOrder {
  status?: unknown;
  gatewayPending?: unknown;
  issuedInTestMode?: unknown;
}

export function decideStandOrderOutcome(
  mode: GatewayMode,
  order: StoredStandOrder | undefined,
  now: Date,
): StandOrderOutcome {
  if (!order) return 'none';
  const recordEnv = envOfPaymentRecord(order.issuedInTestMode);
  if (recordEnv === 'unknown') return 'not-yours';
  if (mode === 'live') {
    if (recordEnv === 'beta') return 'absent';
  } else if (recordEnv === 'live') {
    return 'not-yours';
  }
  if (order.status === 'paid') return 'own-paid';
  if (order.status === 'pending' && isPendingPaymentHoldActive(order.gatewayPending, now)) {
    return 'own-pending-hold';
  }
  return 'own-replaceable';
}
