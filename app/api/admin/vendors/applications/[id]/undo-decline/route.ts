import { NextResponse } from 'next/server';
import { formRecordVisibleToRequest } from '@/lib/admin-record-env';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { VENDOR_APPLICATIONS_COLLECTION } from '@/lib/vendor-applications';
import {
  undoVendorApplicationDecline,
  type UndoDeclineAuthorisation,
  type UndoDeclineDb,
} from '@/lib/vendor-application-undo-decline';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';

/**
 * POST /api/admin/vendors/applications/[id]/undo-decline -- admin-only. Same
 * getAdminSession-then-hasCapability('review-vendor-applications') gate as the review route.
 * Returns a declined application to `pending`; sends no email. See
 * lib/vendor-application-undo-decline.ts.
 */
async function authorise(now: Date): Promise<UndoDeclineAuthorisation> {
  const session = await getAdminSession();
  if (!session.ok) {
    const unauthenticated = session.reason === 'no-session' || session.reason === 'invalid-session';
    return unauthenticated
      ? { ok: false, status: 401, error: 'Unauthorized' }
      : { ok: false, status: 403, error: 'Forbidden' };
  }
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  if (!hasCapability(session.decodedToken, NATIONAL_SHOW_ID, 'review-vendor-applications', { now, lookupShowWindow })) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  const email = session.decodedToken.email;
  if (!email) {
    return { ok: false, status: 500, error: 'Unable to attribute this change.' };
  }
  return { ok: true, uid: session.decodedToken.uid, email };
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const { id } = await params;
  const now = new Date();
  try {
    const outcome = await undoVendorApplicationDecline(id, {
      authorise: () => authorise(now),
      // The Admin SDK Firestore satisfies the structural subset the helper needs.
      db: getFirestore(initAdmin()) as unknown as UndoDeclineDb,
      applicationsCollection: VENDOR_APPLICATIONS_COLLECTION,
      isVisible: (record) => formRecordVisibleToRequest(request, record),
    });
    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (error) {
    console.error(
      '[admin/vendors/applications/undo-decline] Failed:',
      error instanceof Error ? error.name : 'unknown error',
    );
    return NextResponse.json({ error: 'Failed to reinstate vendor application.' }, { status: 500 });
  }
}
