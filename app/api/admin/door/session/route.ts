import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { refuseCrossSiteAdminReadRequest } from '@/lib/admin-request-guard';

/**
 * Who is signed in at the door, answered online only. The door page the service worker stores
 * carries no staff identity (offline door plan F8), so the scanner asks here for the uid its
 * offline list is keyed to. Same gate as the list download: cross-site guard, valid admin
 * session, `scan-checkin` capability. The body is the uid alone, never cached.
 */
const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

function json(body: unknown, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function GET(request: Request) {
  const crossSite = refuseCrossSiteAdminReadRequest(request);
  if (crossSite) return crossSite;

  const session = await getAdminSession();
  if (!session.ok) {
    const unauthenticated = session.reason === 'no-session' || session.reason === 'invalid-session';
    return json({ error: unauthenticated ? 'Unauthorized' : 'Forbidden' }, unauthenticated ? 401 : 403);
  }
  if (!(await adminHasCapability(session.decodedToken, 'scan-checkin'))) {
    return json({ error: 'Forbidden' }, 403);
  }
  return json({ uid: session.decodedToken.uid }, 200);
}
