import { getFirestore } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { listingRefusal, publishVendorListing } from '@/lib/vendor-listing';
import { readVendorLogoFromStorage } from '@/lib/vendor-listing-logo-source';
import { createListingSanityClient } from '@/lib/vendor-listing-sanity';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import type { VendorSubmission } from '@/types/index';

/**
 * The automatic listing publish that follows a settled stand payment. Called by the shared
 * stand-payment notification handler (lib/vendor-stand-payment-notification.ts) strictly AFTER
 * its settlement transaction commits, and only for a live stand order that this delivery flipped
 * to paid. A listing failure must never fail, delay beyond the bound, or roll back a payment:
 * runListingSyncAfterCommit never rejects and resolves within the timeout.
 *
 * REFERENCE GOLDEN.
 */

/** Same bound as the payment emails it runs beside, so the gateway's 200 is not delayed further. */
export const LISTING_SYNC_TIMEOUT_MS = 5000;

/** Identifies the automatic path in listingPublishedBy (an admin publish stores the admin email). */
export const PAYMENT_NOTIFICATION_ACTOR = 'payment-notification';

export async function runListingSyncAfterCommit(
  sync: () => Promise<void>,
  timeoutMs: number = LISTING_SYNC_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    // The sync is started inside the try so a synchronous throw is caught like a rejection.
    const outcome = await Promise.race([Promise.resolve().then(sync), timeout]);
    if (outcome === 'timeout') {
      console.error('[vendor-listing] Listing sync after payment timed out (non-fatal); the admin can publish it.');
    }
  } catch (error) {
    console.error(
      '[vendor-listing] Listing sync after payment failed (non-fatal):',
      error instanceof Error ? error.name : 'unknown error',
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Default sync: re-reads the committed submission, gates it, publishes create-once, writes the
 *  audit fields. Every early exit logs the vendorSubmissionId and a reason code, never a field. */
export async function syncVendorListingAfterPayment(vendorSubmissionId: string): Promise<void> {
  const db = getFirestore(initAdmin());
  const ref = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(vendorSubmissionId);
  const snapshot = await ref.get();
  if (!snapshot.exists) return;
  // Admin SDK snapshot data; every field publishVendorListing reads is optional-safe.
  const submission = { ...(snapshot.data() as Omit<VendorSubmission, 'id'>), id: vendorSubmissionId };

  // Gate before building the Sanity client, so a refused vendor never needs the CMS token.
  const refusal = listingRefusal(submission);
  if (refusal) {
    console.info('[vendor-listing] Paid vendor not listed automatically:', { vendorSubmissionId, reason: refusal });
    return;
  }

  const result = await publishVendorListing(
    { sanity: createListingSanityClient(), readLogo: readVendorLogoFromStorage, now: new Date() },
    { submission, acknowledgeNoConsent: false, actor: PAYMENT_NOTIFICATION_ACTOR },
  );
  if (!result.ok) {
    console.info('[vendor-listing] Paid vendor not listed automatically:', { vendorSubmissionId, reason: result.reason });
    return;
  }
  await ref.update({ ...result.auditPatch });
}
