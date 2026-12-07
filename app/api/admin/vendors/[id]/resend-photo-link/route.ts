import { getSecret } from '@/lib/secrets';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { NextRequest, NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { mintVendorPhotoUploadUrl } from '@/lib/vendor-photo-resume-link';
import { decidePhotoLinkRotation } from '@/lib/vendor-photo-link-eligibility';
import { PHOTO_LINK_GENERATION_FIELD } from '@/lib/vendor-photo-link-generation';
import { mailOriginsFor } from '@/lib/mail-origins';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';

/**
 * POST /api/admin/vendors/[id]/resend-photo-link -- gives an admin a fresh photo-resume link
 * for a vendor who never received, or lost, the one in their registration-received email
 * (mission vendor-flow-fixes, F2). Same getAdminSession()-then-hasCapability gate as
 * resend-payment-link (no new capability).
 *
 * ALWAYS mints a fresh link, sends no email and writes nothing: the admin copies the returned
 * `photoUrl` to the vendor. Refused for submissions the upload endpoint no longer accepts files for
 * (approved or rejected) and ones already holding all 3 product photos.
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

  // Checked before the rotation: an unset secret must never revoke the old link without a new one.
  const secret = getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET');
  if (!secret) {
    console.error(
      '[admin/vendors/resend-photo-link] VENDOR_STAND_PAYMENT_TOKEN_SECRET is unset; link refused.',
    );
    return NextResponse.json(
      {
        error:
          'Cannot generate a photo upload link: VENDOR_STAND_PAYMENT_TOKEN_SECRET is not configured, so a new link could never be redeemed.',
      },
      { status: 503 },
    );
  }

  // vendor-upload-hardening ADR-2: decide and bump the photo-link generation in one transaction, so
  // every earlier link for this vendor stops working the moment this one is issued.
  const db = getFirestore(initAdmin());
  const ref = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(id);
  // Environment guard first: a record this host does not own is answered 404 before any write.
  const existing = await ref.get();
  if (!existing.exists || !formRecordVisibleToRequest(request, existing.data())) {
    return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
  }
  const outcome = await db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists || !formRecordVisibleToRequest(request, snapshot.data())) return null;
    const data = snapshot.data() ?? {};
    const decision = decidePhotoLinkRotation(id, data);
    if (decision.ok) tx.update(ref, { [PHOTO_LINK_GENERATION_FIELD]: decision.generation });
    return { decision, status: data.status };
  });
  if (outcome === null) {
    return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
  }

  const { decision } = outcome;
  const data = { status: outcome.status };
  if (!decision.ok && decision.reason === 'locked') {
    // No new prose: a rejected submission keeps its existing sentence; an approved one carries a
    // machine-readable code only, so the admin table falls back to its existing generic failure
    // line (only reachable from a table that was loaded before the decision).
    return NextResponse.json(
      data.status === 'rejected'
        ? { error: 'Cannot generate a photo upload link: this submission has been rejected.' }
        : { code: 'submission-decided' },
      { status: 409 },
    );
  }
  if (!decision.ok) {
    return NextResponse.json(
      { error: 'Cannot generate a photo upload link: this submission already has all 3 product photos.' },
      { status: 409 },
    );
  }

  const { url } = mintVendorPhotoUploadUrl({
    vendorSubmissionId: id,
    secret,
    now,
    generation: decision.generation,
    siteUrl: mailOriginsFor(hostContextOfHeaders(request.headers).env).nos,
  });

  return NextResponse.json({ success: true, photoUrl: url });
}
