import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { formRecordVisibleIn, paymentRecordVisibleIn } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { requestHostContext } from '@/lib/request-deploy-env';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { findApplicationForSubmission } from '@/lib/vendor-submission-application';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { VENDOR_STAND_ORDERS_COLLECTION } from '@/lib/vendor-stand-orders';
import { serializeVendorSubmission } from '@/lib/firestore-serialization';
import { PageHeader, PageShell } from '@/components/admin/PageHeader';
import {
  VendorSubmissionDetail,
  type StandPaymentFacts,
} from '@/components/admin/VendorSubmissionDetail';
import { loadStandPaidSizeView } from '@/lib/vendor-stand-paid-size';
import { standPaymentLinkAdminView } from '@/lib/vendor-stand-payment-link';
import { readStandPaymentExceptionOverflow } from '@/lib/vendor-stand-attempts';
import { BUTTON_SECONDARY } from '@/components/admin/tokens';
import type { VendorStandOrderStatus } from '@/types/index';

/**
 * /admin/vendors/[id] -- read-only view of one full vendor registration. The subtree layout
 * already gates /admin/vendors, but this page holds full PII (addresses, vehicle plates,
 * insurance policy numbers) and a Next layout is not re-run on every client navigation, so the
 * same session and capability check is repeated here. This page performs no Firestore writes.
 */
export const dynamic = 'force-dynamic';

const STAND_ORDER_STATUSES: readonly VendorStandOrderStatus[] = ['pending', 'paid', 'failed', 'cancelled'];

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value !== 'object' || value === null) return null;
  const toDate = (value as { toDate?: unknown }).toDate;
  return typeof toDate === 'function' ? (toDate.call(value) as Date) : null; // Firestore Timestamp
}

/** Reads the stand order's paymentExceptions ledger defensively; anything malformed is skipped. */
function readPaymentExceptions(raw: unknown): StandPaymentFacts['exceptions'] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const item = entry as Record<string, unknown>;
    if (item.kind !== 'duplicate' && item.kind !== 'unmatched') return [];
    return [
      {
        kind: item.kind,
        gatewayPaymentId: typeof item.gatewayPaymentId === 'string' ? item.gatewayPaymentId : null,
        grossAmountCents: typeof item.grossAmountCents === 'number' ? item.grossAmountCents : null,
        recordedAt: asDate(item.recordedAt),
      },
    ];
  });
}

export default async function VendorSubmissionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await getAdminSession();
  if (!session.ok) {
    redirect('/admin/login');
  }

  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  if (!hasCapability(session.decodedToken, NATIONAL_SHOW_ID, 'review-vendor-applications', { now, lookupShowWindow })) {
    redirect('/admin');
  }

  const { id } = await params;
  const db = getFirestore(initAdmin());

  const snapshot = await db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(id).get();
  const { env } = await requestHostContext();
  // A registration of the other environment is not found here (split F5).
  if (!snapshot.exists || !formRecordVisibleIn(env, snapshot.data()?.deployEnv)) {
    notFound();
  }
  const submission = serializeVendorSubmission(snapshot.id, snapshot.data() ?? {});

  const standOrderSnapshot = await db.collection(VENDOR_STAND_ORDERS_COLLECTION).doc(id).get();
  // DR3: a stand order of the other environment reads as not started.
  const standOrderVisible =
    standOrderSnapshot.exists &&
    paymentRecordVisibleIn(env, standOrderSnapshot.data()?.issuedInTestMode);
  const rawStandStatus = standOrderVisible ? standOrderSnapshot.data()?.status : null;
  const standOrderStatus =
    STAND_ORDER_STATUSES.find((status) => status === rawStandStatus) ?? null;

  const application = await findApplicationForSubmission(db, submission);

  // SEC-22: link state comes from the raw document (the serialiser drops the record); the view
  // never carries the nonce. Ledger facts are read only when the order belongs to this environment.
  const standOrderData = standOrderVisible ? standOrderSnapshot.data() : undefined;
  const standPayment: StandPaymentFacts = {
    link: standPaymentLinkAdminView(snapshot.data()?.standPaymentLink, now),
    settledFromEarlierAttempt: standOrderData?.settledFromEarlierAttempt === true,
    exceptions: readPaymentExceptions(standOrderData?.paymentExceptions),
    overflowCount: readStandPaymentExceptionOverflow(standOrderData?.paymentExceptionsOverflow).count,
  };

  return (
    <PageShell>
      <PageHeader
        title={submission.businessName}
        subtitle={submission.contactEmail}
        actions={
          <Link href="/admin/vendors" className={BUTTON_SECONDARY}>
            Back to vendors
          </Link>
        }
      />
      <VendorSubmissionDetail
        submission={submission}
        standOrderStatus={standOrderStatus}
        standOrderSize={await loadStandPaidSizeView(
          async () => (standOrderSnapshot.exists ? standOrderSnapshot.data() : undefined),
          id,
          env,
        )}
        application={application}
        standPayment={standPayment}
      />
    </PageShell>
  );
}

