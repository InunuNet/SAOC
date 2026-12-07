import { NextRequest, NextResponse } from 'next/server';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { LISTING_REFUSAL_MESSAGES, publishVendorListing, refreshVendorListing } from '@/lib/vendor-listing';
import { readVendorLogoFromStorage } from '@/lib/vendor-listing-logo-source';
import { createListingSanityClient, SanityNotConfiguredError } from '@/lib/vendor-listing-sanity';
import type { VendorSubmission } from '@/types/index';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';

export const runtime = 'nodejs';

/**
 * POST /api/admin/vendors/[id]/publish-listing -- admin-only. Body `{ mode?: 'publish' | 'refresh',
 * acknowledgeNoConsent?: boolean }`. 'publish' (the default) creates the listing once for an
 * approved, paid, live vendor; 'refresh' re-projects an existing listing (lib/vendor-listing.ts).
 * Every refusal is 409 with `reason` and an admin message. The audit fields are written with
 * ref.update after Sanity succeeds; an audit failure is logged and never undoes the Sanity write.
 *
 * REFERENCE GOLDEN.
 */
interface PublishListingBody {
  acknowledgeNoConsent?: unknown;
  mode?: unknown;
}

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

  let body: PublishListingBody = {};
  try {
    body = (await request.json()) as PublishListingBody;
  } catch {
    // An empty body is valid: publish mode, acknowledgeNoConsent false.
  }
  if (body.mode !== undefined && body.mode !== 'publish' && body.mode !== 'refresh') {
    return NextResponse.json({ error: 'Unknown mode' }, { status: 400 });
  }
  const mode = body.mode === 'refresh' ? 'refresh' : 'publish';

  const db = getFirestore(initAdmin());
  const ref = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(id);
  const snapshot = await ref.get();
  if (!snapshot.exists || !formRecordVisibleToRequest(request, snapshot.data())) {
    return NextResponse.json({ error: 'Vendor submission not found.' }, { status: 404 });
  }
  // Admin SDK snapshot data; fields read by the listing module are optional-safe.
  const submission = { ...(snapshot.data() as Omit<VendorSubmission, 'id'>), id };

  let result;
  try {
    const deps = { sanity: createListingSanityClient(), readLogo: readVendorLogoFromStorage, now };
    result =
      mode === 'refresh'
        ? await refreshVendorListing(deps, { submission })
        : await publishVendorListing(deps, {
            submission,
            acknowledgeNoConsent: body.acknowledgeNoConsent === true,
            actor: session.decodedToken.email ?? null,
          });
  } catch (error) {
    if (error instanceof SanityNotConfiguredError) {
      console.error('[admin/vendors/publish-listing] SANITY_API_TOKEN is unset.');
      return NextResponse.json({ error: 'CMS not configured' }, { status: 500 });
    }
    console.error(
      '[admin/vendors/publish-listing] Publish failed:',
      id,
      error instanceof Error ? error.name : 'unknown error',
    );
    return NextResponse.json({ error: 'Publish failed' }, { status: 500 });
  }

  if (!result.ok) {
    return NextResponse.json({ error: LISTING_REFUSAL_MESSAGES[result.reason], reason: result.reason }, { status: 409 });
  }

  let auditWritten = false;
  try {
    await ref.update({ ...result.auditPatch });
    auditWritten = true;
  } catch (error) {
    console.error(
      '[admin/vendors/publish-listing] Audit write failed:',
      id,
      error instanceof Error ? error.name : 'unknown error',
    );
  }

  // `listing` is the audit just stored, so the admin row can show it without a reload; it is
  // left out when the write failed, so the row never runs ahead of Firestore.
  return NextResponse.json({
    success: true,
    outcome: result.outcome,
    documentId: result.documentId,
    warnings: result.warnings,
    ...(auditWritten ? { listing: result.auditPatch } : {}),
  });
}
