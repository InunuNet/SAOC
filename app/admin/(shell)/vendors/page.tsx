import { getFirestore } from 'firebase-admin/firestore';

import { formRecordVisibleIn, paymentRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { requestHostContext } from '@/lib/request-deploy-env';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { VENDOR_STAND_ORDERS_COLLECTION } from '@/lib/vendor-stand-orders';
import {
  buildSizeMismatchMap,
  buildStandAmountMap,
  readStandOrderSizeFacts,
  type StandOrderSizeFacts,
} from '@/lib/vendor-stand-paid-size';
import { serializeVendorSubmission } from '@/lib/firestore-serialization';
import { PageHeader, PageShell } from '@/components/admin/PageHeader';
import { VendorReviewTable } from '@/components/admin/VendorReviewTable';
import type { VendorSubmission, VendorStandOrderStatus } from '@/types/index';
import { requireAdminPage, strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { BUTTON_SECONDARY } from '@/components/admin/tokens';

/**
 * /admin/vendors — vendor application review listing (mission vendor-registration F6).
 * Sits inside app/admin/(shell)/vendors/layout.tsx's capability gate; this file is a UI-only
 * listing + approve/reject surface, not itself contract-tested (see
 * contracts/golden/vendor-f6-review-workflow/README.md's "What this contract does NOT
 * prove"). Reads vendorSubmissions directly via the Admin SDK, mirroring the tickets page's
 * fetchTickets() rather than round-tripping through its own GET /api/admin/vendors.
 */
// This page never reads cookies/headers itself (the admin-session check lives in
// app/admin/(shell)/vendors/layout.tsx), so Next has no signal to treat it as dynamic and will
// prerender it at build time -- calling initAdmin() during a cloud build then throws
// ("Missing Firebase Admin credentials"), because FIREBASE_ADMIN_* are runtime-only secrets
// there. Firestore must only be read at request time, never during the build.
export const dynamic = 'force-dynamic';

export default async function VendorsAdminPage() {
  const session = await requireAdminPage('review-vendor-applications');
  // The CSV is personal data: the link shows only to a session the export route will accept.
  const canExportCsv =
    (await strictCapabilityAllowed(session.decodedToken, 'review-vendor-applications')) &&
    (await strictCapabilityAllowed(session.decodedToken, 'export-buyer-data'));
  const { env } = await requestHostContext();
  const [submissions, standOrders] = await Promise.all([
    fetchVendorSubmissions(env),
    fetchStandOrders(env),
  ]);

  return (
    <PageShell>
      <PageHeader
        title="Vendors"
        actions={
          canExportCsv ? (
            // eslint-disable-next-line @next/next/no-html-link-for-pages -- API download endpoint, full navigation intended (root catch-all makes the rule match every path)
            <a href="/api/admin/vendors/export-csv" className={BUTTON_SECONDARY}>
              Download CSV
            </a>
          ) : undefined
        }
      />
      <VendorReviewTable
        submissions={submissions}
        standPaymentStatusById={standOrders.statusById}
        sizeMismatchById={buildSizeMismatchMap(submissions, standOrders.sizeById)}
        standAmountById={buildStandAmountMap(submissions, standOrders.sizeById)}
      />
    </PageShell>
  );
}

// Newest first, ordered by Firestore; the table never re-sorts.
async function fetchVendorSubmissions(env: DeployEnv): Promise<VendorSubmission[]> {
  const db = getFirestore(initAdmin());
  const snapshot = await db
    .collection(VENDOR_SUBMISSIONS_COLLECTION)
    .orderBy('submittedAt', 'desc')
    .get();

  return snapshot.docs
    .filter((doc) => formRecordVisibleIn(env, doc.data().deployEnv))
    .map((doc) => serializeVendorSubmission(doc.id, doc.data()));
}

/**
 * F32 (vendor-gated-registration-flow, M3) — READ-ONLY. Keyed by vendorSubmissionId (the
 * vendorStandOrders doc id, by construction — see lib/vendor-stand-orders.ts). A submission
 * absent from this map has "not started" -- no stand order has ever been created for it. This
 * page never writes to vendorStandOrders; only lib/vendor-stand-payment-notification.ts (F31's
 * settlement handler) may set its `status` to 'paid'.
 */
async function fetchStandOrders(env: DeployEnv): Promise<{
  statusById: Record<string, VendorStandOrderStatus>;
  sizeById: Record<string, StandOrderSizeFacts | null>;
}> {
  const db = getFirestore(initAdmin());
  const snapshot = await db.collection(VENDOR_STAND_ORDERS_COLLECTION).get();

  const statusById: Record<string, VendorStandOrderStatus> = {};
  const sizeById: Record<string, StandOrderSizeFacts | null> = {};
  for (const doc of snapshot.docs) {
    // DR3: a stand order of the other environment is hidden, so the row reads "not started".
    if (!paymentRecordVisibleIn(env, doc.data().issuedInTestMode)) continue;
    statusById[doc.id] = doc.data().status as VendorStandOrderStatus;
    sizeById[doc.id] = readStandOrderSizeFacts(doc.data());
  }
  return { statusById, sizeById };
}
