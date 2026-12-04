import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import type { GatewayMode } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { logFailureSafely } from '@/lib/safe-log';

/**
 * live-beta-split F4 -- "recorded for reconciliation". A verified payment notification whose mode
 * (sandbox or live) differs from the mode the order was created in is never settled: money may
 * have moved, so the order stays unsettled and this module leaves one visible trace on the order
 * document itself, in the same place the receipt outcome (lib/receipt-record.ts) and the late
 * settlement flag (lib/late-settlement-flag.ts) are kept:
 *
 *   paymentModeMismatch = { notificationMode, orderMode, detectedAt }
 *
 * It is one set-with-merge of that single field. It never touches `status`, `expiresAt`, tickets
 * or any other field, so the reconcile job still finds the order exactly as before (reserved and
 * past expiry) and an admin reading the order sees why it was not settled. Best effort and capped,
 * it can never throw into the notification handler, which must still acknowledge the gateway.
 * No buyer data is written: only the two mode labels and a timestamp.
 */

/** Hard cap on the single mismatch write. */
export const MODE_MISMATCH_WRITE_CAP_MS = 2000;

export type RecordedOrderMode = 'sandbox' | 'live' | 'unstamped-or-malformed';

export interface PaymentModeMismatchRecord {
  notificationMode: GatewayMode;
  orderMode: RecordedOrderMode;
  detectedAt: Timestamp;
}

export interface RecordModeMismatchInput {
  /** Firestore collection holding the order ('orders' or 'vendorStandOrders'). */
  collection: string;
  docId: string;
  notificationMode: GatewayMode;
  /** The order's stored `issuedInTestMode`, exactly as read. */
  storedStamp: unknown;
  now: Timestamp;
}

export function describeOrderMode(storedStamp: unknown): RecordedOrderMode {
  if (storedStamp === true) return 'sandbox';
  if (storedStamp === false) return 'live';
  return 'unstamped-or-malformed';
}

export function buildModeMismatchRecord(input: RecordModeMismatchInput): PaymentModeMismatchRecord {
  return {
    notificationMode: input.notificationMode,
    orderMode: describeOrderMode(input.storedStamp),
    detectedAt: input.now,
  };
}

export async function recordPaymentModeMismatch(
  input: RecordModeMismatchInput,
  capMs: number = MODE_MISMATCH_WRITE_CAP_MS
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), capMs);
    });
    const write = getFirestore(initAdmin())
      .collection(input.collection)
      .doc(input.docId)
      .set({ paymentModeMismatch: buildModeMismatchRecord(input) }, { merge: true })
      .then(() => 'written' as const);
    // A rejection after the cap already won must not become an unhandled rejection.
    write.catch(() => undefined);
    const outcome = await Promise.race([write, timedOut]);
    if (outcome === 'timeout') {
      console.warn('[payment-mode-mismatch] Mismatch write timed out; not recorded');
    }
  } catch (error) {
    logFailureSafely('[payment-mode-mismatch] could not record the mode mismatch', error);
  } finally {
    clearTimeout(timer);
  }
}
