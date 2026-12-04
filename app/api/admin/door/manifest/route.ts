import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { refuseCrossSiteAdminReadRequest } from '@/lib/admin-request-guard';
import { createFirestoreCheckinAttemptsStore } from '@/lib/checkin-audit-store';
import { getCheckinContext, type CheckinContext } from '@/lib/checkin-context';
import { auditNotAuthorizedAttempt } from '@/lib/checkin-unauth-audit';
import { buildManifest } from '@/lib/door-offline/manifest-build';
import { createFirestoreManifestStore } from '@/lib/door-offline/manifest-store';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { isTicketingTestMode } from '@/lib/ticketing-test-mode';

/**
 * Door list download: the ticket list a door phone keeps so check-in works when the venue
 * internet fails (docs/door-offline-manifest.md). Same gate as POST /api/admin/checkin: the
 * cross-site guard, a valid admin session and the `scan-checkin` capability, all before any
 * read. The body holds only {k,t,s,d,c,x} per ticket (lib/door-offline/manifest-entry.ts): no
 * names, e-mails, orders, payments or booking references.
 */

/** `private`: a shared cache must never hold the list; `no-store`: neither may the browser. */
const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

function json(body: unknown, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

async function refuseNotAuthorized(request: Request, status: 401 | 403): Promise<NextResponse> {
  const error = status === 401 ? 'Unauthorized' : 'Forbidden';
  await auditNotAuthorizedAttempt({
    headers: request.headers,
    store: createFirestoreCheckinAttemptsStore(),
    error,
  });
  return json({ success: false, code: 'not-authorized', error }, status);
}

export async function GET(request: Request) {
  const crossSite = refuseCrossSiteAdminReadRequest(request);
  if (crossSite) return crossSite;

  const session = await getAdminSession();
  if (!session.ok) {
    return refuseNotAuthorized(
      request,
      session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403
    );
  }
  if (!(await adminHasCapability(session.decodedToken, 'scan-checkin'))) {
    return refuseNotAuthorized(request, 403);
  }

  const serverNow = new Date();
  // Strict show-window read FIRST: a failure answers 503 before anything is created or written,
  // and the phone keeps the list it already holds.
  let context: CheckinContext;
  try {
    context = await getCheckinContext(serverNow);
  } catch (error) {
    console.error('[admin/door/manifest] Check-in context unavailable:', error);
    return json({ success: false, code: 'unavailable', error: 'Door list unavailable.' }, 503);
  }

  try {
    const manifest = await buildManifest({
      store: createFirestoreManifestStore(),
      context,
      showId: NATIONAL_SHOW_ID,
      serverNow,
      since: new URL(request.url).searchParams.get('since'),
      liveMode: !isTicketingTestMode(),
      uid: session.decodedToken.uid,
    });
    return json(manifest, 200);
  } catch (error) {
    console.error('[admin/door/manifest] Building the door list failed:', error);
    return json({ success: false, code: 'infra-error', error: 'Door list unavailable.' }, 500);
  }
}
