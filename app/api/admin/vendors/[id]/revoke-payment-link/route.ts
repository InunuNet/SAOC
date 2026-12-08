import { randomBytes } from 'node:crypto';

import { NextRequest, NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { initAdmin } from '@/lib/firebase-admin';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { buildStandPaymentLinkRevocation } from '@/lib/vendor-stand-payment-link';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';

/**
 * SEC-22 (spec stand-link-sec22, D4). POST /api/admin/vendors/[id]/revoke-payment-link: stops
 * every stand-payment link for one submission until the next "Get new payment link" or approval.
 * Same gate as resend-payment-link, in the same order. Writes only vendorSubmissions/{id}
 * .standPaymentLink, with update, inside a transaction so two admins revoking at once keep the
 * first revokedAt. Never touches vendorStandOrders: an attempt already at the bank still settles.
 * Sends nothing.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const session = await getAdminSession();
  if (!session.ok) {
    const status = session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403;
    return NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status });
  }

  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  if (!hasCapability(session.decodedToken, NATIONAL_SHOW_ID, 'review-vendor-applications', { now, lookupShowWindow })) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { id } = await params;
  const db = getFirestore(initAdmin());
  const submissionRef = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(id);

  try {
    // The environment guard runs before the transaction, as on every sibling [id] route: a beta
    // request never opens a transaction on a live vendor's record.
    const preSnapshot = await submissionRef.get();
    if (!preSnapshot.exists || !formRecordVisibleToRequest(request, preSnapshot.data())) {
      return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
    }
    const outcome = await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(submissionRef);
      // Re-checked on the transaction's own read: the record may be gone by now.
      if (!snapshot.exists || !formRecordVisibleToRequest(request, snapshot.data())) {
        return 'not-found' as const;
      }
      const revocation = buildStandPaymentLinkRevocation({
        existing: snapshot.data()?.standPaymentLink,
        freshNonce: randomBytes(16).toString('hex'),
        now,
        revokedBy: session.decodedToken.email ?? null,
      });
      if (revocation.changed) {
        transaction.update(submissionRef, { standPaymentLink: revocation.record });
      }
      return 'revoked' as const;
    });
    if (outcome === 'not-found') {
      return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(
      '[admin/vendors/revoke-payment-link] Could not disable the payment link:',
      error instanceof Error ? error.message : 'unknown error',
    );
    return NextResponse.json({ error: 'Could not disable the payment link. Please try again.' }, { status: 500 });
  }
}
