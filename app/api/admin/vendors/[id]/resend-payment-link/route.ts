import { getSecret } from '@/lib/secrets';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { NextRequest, NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { VENDOR_STAND_ORDERS_COLLECTION } from '@/lib/vendor-stand-orders';
import { mintVendorStandPaymentToken } from '@/lib/vendor-stand-payment-token';
import { buildStandPaymentLinkRecord } from '@/lib/vendor-stand-payment-link';
import { mailOriginsFor } from '@/lib/mail-origins';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { buildVendorStandPaymentUrl } from '@/lib/vendor-stand-payment-url';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';

/**
 * POST /api/admin/vendors/[id]/resend-payment-link -- the escape hatch for a lost/failed
 * stand-payment email (mission vendor-gated-registration-flow, M3/F28). Same
 * getAdminSession()-then-hasCapability gate as the review route (no new capability invented).
 * See contracts/golden/vendor-gated-registration-flow-m3/README.md "Approval triggers the
 * mint" for the full decision record.
 *
 * Same "reissue, not unlock" shape as F25 (M4)'s reissue-code route -- ALWAYS mints a fresh
 * token and returns it (no email), never a "view the existing link" mechanism. Callable any time the
 * submission is currently 'approved' and its stand order (if any) is not yet 'paid'.
 *
 * SEC-22: each mint writes vendorSubmissions/{id}.standPaymentLink, so the previous link stops
 * working. The admin control copies a link it already shows instead of minting again.
 *
 * Reissue, no email (mission backlog-wave-2026-10-28, F2a): approval already emails the link
 * and the admin control is copy-only, so this route sends nothing -- a click must not hand the
 * vendor a duplicate email. The response always returns `paymentUrl` for the admin to copy.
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
  const submissionSnapshot = await submissionRef.get();
  if (!submissionSnapshot.exists || !formRecordVisibleToRequest(request, submissionSnapshot.data())) {
    return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
  }

  const data = submissionSnapshot.data() ?? {};
  if (data.status !== 'approved') {
    return NextResponse.json(
      { error: 'Cannot resend a payment link: this submission is not approved.' },
      { status: 409 },
    );
  }

  const standOrderSnapshot = await db.collection(VENDOR_STAND_ORDERS_COLLECTION).doc(id).get();
  if (standOrderSnapshot.exists && standOrderSnapshot.data()?.status === 'paid') {
    return NextResponse.json(
      { error: 'Cannot resend a payment link: this stand has already been paid for.' },
      { status: 409 },
    );
  }

  const secret = getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET');
  if (!secret) {
    console.error(
      '[admin/vendors/resend-payment-link] VENDOR_STAND_PAYMENT_TOKEN_SECRET is unset; resend refused.',
    );
    return NextResponse.json(
      {
        error:
          'Cannot resend a payment link: VENDOR_STAND_PAYMENT_TOKEN_SECRET is not configured, so a new link could never be redeemed.',
      },
      { status: 503 },
    );
  }

  // ALWAYS mints fresh -- never re-reads or re-derives a prior token. See "reissue, not
  // unlock" above.
  const { token, nonce, expiresAt } = mintVendorStandPaymentToken({
    vendorSubmissionId: id,
    secret,
    now,
  });
  // SEC-22 (D1): record the new link BEFORE it is returned. It supersedes every earlier link
  // (only the newest nonce is accepted). A failed write returns no URL, so no unrecorded link
  // can reach a vendor.
  try {
    await submissionRef.update({
      standPaymentLink: buildStandPaymentLinkRecord({
        nonce,
        issuedAt: now,
        expiresAt,
        issuedBy: session.decodedToken.email ?? null,
      }),
      // Round 1 F2: a fresh link is the recovery for a failed automatic email; clear the flag.
      standPaymentLinkEmailFailedAt: null,
    });
  } catch (error) {
    console.error(
      '[admin/vendors/resend-payment-link] Could not record the new payment link:',
      error instanceof Error ? error.message : 'unknown error',
    );
    return NextResponse.json(
      { error: 'Could not save the new payment link. Please try again.' },
      { status: 500 },
    );
  }
  const paymentUrl = buildVendorStandPaymentUrl(
    token,
    mailOriginsFor(hostContextOfHeaders(request.headers).env),
  );

  return NextResponse.json({ success: true, paymentUrl });
}
