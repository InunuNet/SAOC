import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import type { GatewayMode } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { logFailureSafely } from '@/lib/safe-log';

/**
 * live-beta-split F4 -- "recorded for reconciliation". A notification whose signature is VALID
 * under the order's own mode key but whose IsTest disagrees with that mode is never settled:
 * money may have moved, so the order stays unsettled and this module leaves one visible trace on
 * the order document itself, beside the receipt outcome (lib/receipt-record.ts):
 *
 *   paymentModeMismatch = { at, mode, provider, isTest }
 *
 * It is one `update` of that single field (never a create: a missing order is not resurrected).
 * It never touches `status`, `expiresAt`, tickets or any other field, so the reconcile job still
 * finds the order reserved and past expiry, and an admin reading the order sees why it was not
 * settled. Best effort and capped, it can never throw into the notification handler, which must
 * still acknowledge the gateway. No buyer data is written. A notice with an invalid signature
 * never reaches this module.
 */

/** Hard cap on the single mismatch write. */
export const MODE_MISMATCH_WRITE_CAP_MS = 2000;

/** The raw IsTest value is attacker-influenced text (after a valid signature); keep it short. */
export const MODE_MISMATCH_IS_TEST_MAX_LENGTH = 8;

export interface PaymentModeMismatchRecord {
  at: Timestamp;
  mode: GatewayMode;
  provider: string;
  isTest: string;
}

export interface RecordModeMismatchInput {
  /** Firestore collection holding the order ('orders' or 'vendorStandOrders'). */
  collection: string;
  docId: string;
  /** The mode whose key verified the signature (the order's own mode). */
  mode: GatewayMode;
  provider: string;
  /** The notice's raw IsTest field; null when absent. */
  rawIsTest: string | null;
  now: Timestamp;
}

export function buildModeMismatchRecord(input: RecordModeMismatchInput): PaymentModeMismatchRecord {
  return {
    at: input.now,
    mode: input.mode,
    provider: input.provider,
    isTest: String(input.rawIsTest ?? '').slice(0, MODE_MISMATCH_IS_TEST_MAX_LENGTH),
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
      .update({ paymentModeMismatch: buildModeMismatchRecord(input) })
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
