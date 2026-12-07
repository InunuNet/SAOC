import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { logFailureSafely } from '@/lib/safe-log';

/**
 * Comp-only: records that the attendee mail outlived its cap. Status 'timed_out' (not 'failed')
 * because the mail may still have been delivered; a late settlement overwrites it with the real
 * outcome (recordReceiptOutcome), and the resend script refuses a timed_out order without --force.
 * Best effort: it never throws.
 */
const ORDERS_COLLECTION = 'orders';
const TIMEOUT_ERROR_TYPE = 'ReceiptSendTimeout';

export async function recordCompReceiptTimedOut(orderId: string, now: Timestamp): Promise<void> {
  try {
    await getFirestore(initAdmin())
      .collection(ORDERS_COLLECTION)
      .doc(orderId)
      .update({
        receiptEmail: { status: 'timed_out', lastAttemptAt: now, lastErrorType: TIMEOUT_ERROR_TYPE },
      });
  } catch (error) {
    logFailureSafely('[comp-receipt-record] could not record the timed-out comp mail', error);
  }
}
