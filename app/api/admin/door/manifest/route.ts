import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { refuseCrossSiteAdminReadRequest } from '@/lib/admin-request-guard';
import { createFirestoreCheckinAttemptsStore } from '@/lib/checkin-audit-store';
import { getCheckinContext, type CheckinContext } from '@/lib/checkin-context';
import { auditNotAuthorizedAttempt } from '@/lib/checkin-unauth-audit';
import { buildManifest, parseSinceCursor } from '@/lib/door-offline/manifest-build';
import { createFirestoreManifestStore } from '@/lib/door-offline/manifest-store';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore } from '@/lib/newsletter-rate-store';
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

// A full list reads every ticket of the show, so each account gets a small allowance; a real
// phone needs one at sign-in, after a wipe and after a key-parameter change. Deltas are cheap
// (docs/door-offline-manifest.md, "Read budget"). Counts are per server instance, like the
// project's other limiters.
const FULL_HOURLY_MAX = 6;
const FULL_DAILY_MAX = 12;
const DELTA_HOURLY_MAX = 60;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FULL_HISTORY_PER_KEY = 20;
const DELTA_HISTORY_PER_KEY = 100;

const fullHourly = createAttemptStore(HOUR_MS, undefined, FULL_HISTORY_PER_KEY);
const fullDaily = createAttemptStore(DAY_MS, undefined, FULL_HISTORY_PER_KEY);
const deltaHourly = createAttemptStore(HOUR_MS, undefined, DELTA_HISTORY_PER_KEY);

function refuseWhenRateLimited(uid: string, now: Date, isFull: boolean): NextResponse | null {
  const checks = isFull
    ? [
        { store: fullHourly, key: `door-full-h:${uid}`, max: FULL_HOURLY_MAX, windowMs: HOUR_MS },
        { store: fullDaily, key: `door-full-d:${uid}`, max: FULL_DAILY_MAX, windowMs: DAY_MS },
      ]
    : [{ store: deltaHourly, key: `door-delta-h:${uid}`, max: DELTA_HOURLY_MAX, windowMs: HOUR_MS }];
  // Hourly first: a request refused by the hourly cap does not spend the daily allowance.
  for (const check of checks) {
    const outcome = consumeRateLimit({ now, ...check.store }, check.key, check.max, check.windowMs);
    if (!outcome.allowed) {
      return NextResponse.json(
        { success: false, code: 'rate-limited', error: 'Too many requests.' },
        {
          status: 429,
          headers: { ...NO_STORE_HEADERS, 'Retry-After': String(outcome.retryAfterSeconds) },
        }
      );
    }
  }
  return null;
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
  const limited = refuseWhenRateLimited(
    session.decodedToken.uid,
    serverNow,
    parseSinceCursor(new URL(request.url).searchParams.get('since'), serverNow) === null
  );
  if (limited) return limited;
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
