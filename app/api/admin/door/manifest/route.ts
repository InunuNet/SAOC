import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { refuseCrossSiteAdminReadRequest } from '@/lib/admin-request-guard';
import { doorIsLiveMode, doorRefusesEnvironment } from '@/lib/deploy-env';
import { createFirestoreCheckinAttemptsStore } from '@/lib/checkin-audit-store';
import { getCheckinContext, type CheckinContext } from '@/lib/checkin-context';
import { deployEnvForHeaders } from '@/lib/checkin-testing/request';
import { auditNotAuthorizedAttempt } from '@/lib/checkin-unauth-audit';
import { buildManifest, planManifest } from '@/lib/door-offline/manifest-build';
import { createTestingSource, createTestTicketSource } from '@/lib/door-offline/manifest-testing';
import { createFirestoreManifestStore } from '@/lib/door-offline/manifest-store';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, type AttemptStore } from '@/lib/newsletter-rate-store';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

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
// Every list request of an account, whatever its kind, bounds the config reads a refusal costs.
const ALL_HOURLY_MAX = 120;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FULL_HISTORY_PER_KEY = 20;
const DELTA_HISTORY_PER_KEY = 100;
const ALL_HISTORY_PER_KEY = 150;

const fullHourly = createAttemptStore(HOUR_MS, undefined, FULL_HISTORY_PER_KEY);
const fullDaily = createAttemptStore(DAY_MS, undefined, FULL_HISTORY_PER_KEY);
const deltaHourly = createAttemptStore(HOUR_MS, undefined, DELTA_HISTORY_PER_KEY);
const allHourly = createAttemptStore(HOUR_MS, undefined, ALL_HISTORY_PER_KEY);

interface Bucket {
  store: AttemptStore;
  key: string;
  max: number;
  windowMs: number;
}

/** Hourly first, then daily; a delta has one bucket. */
function bucketsFor(uid: string, isFull: boolean): Bucket[] {
  if (!isFull) {
    return [{ store: deltaHourly, key: `door-delta-h:${uid}`, max: DELTA_HOURLY_MAX, windowMs: HOUR_MS }];
  }
  return [
    { store: fullHourly, key: `door-full-h:${uid}`, max: FULL_HOURLY_MAX, windowMs: HOUR_MS },
    { store: fullDaily, key: `door-full-d:${uid}`, max: FULL_DAILY_MAX, windowMs: DAY_MS },
  ];
}

/**
 * Seconds to wait when any bucket is full, else null. Records nothing: a refused request must
 * not spend an allowance or lengthen its own lockout. The wait is computed as if the attempt
 * were counted, so it can be one step later than strictly needed, never earlier.
 */
function waitSeconds(buckets: Bucket[], now: Date): number | null {
  let wait: number | null = null;
  for (const bucket of buckets) {
    const outcome = consumeRateLimit(
      { now, getPriorAttempts: bucket.store.getPriorAttempts, recordAttempt: () => undefined },
      bucket.key,
      bucket.max,
      bucket.windowMs
    );
    if (!outcome.allowed) wait = Math.max(wait ?? 0, outcome.retryAfterSeconds);
  }
  return wait;
}

function refusalFor(wait: number): NextResponse {
  return NextResponse.json(
    { success: false, code: 'rate-limited', error: 'Too many attempts. Please try again later.' },
    { status: 429, headers: { ...NO_STORE_HEADERS, 'Retry-After': String(wait) } }
  );
}

/** Checks and, only when every bucket has room, counts the request (no await in between). */
function consumeAll(buckets: Bucket[], now: Date): NextResponse | null {
  const wait = waitSeconds(buckets, now);
  if (wait !== null) return refusalFor(wait);
  for (const bucket of buckets) bucket.store.recordAttempt(bucket.key, now);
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

  // First decision after authentication: an unknown environment serves no list and reads nothing,
  // so the phone keeps the list it already holds.
  const env = deployEnvForHeaders(request.headers);
  if (doorRefusesEnvironment(env)) {
    console.error('[admin/door/manifest] Unknown deploy environment:', { operation: 'resolve deploy environment' });
    return json({ success: false, code: 'unavailable', error: 'Check-in failed. Please try again.' }, 503);
  }

  const serverNow = new Date();
  const uid = session.decodedToken.uid;
  const since = new URL(request.url).searchParams.get('since');
  // Every request is counted against the all-requests bucket before any read, including ones
  // the served-kind buckets refuse later; a request this bucket refuses is not counted again.
  const allBuckets: Bucket[] = [
    { store: allHourly, key: `door-all-h:${uid}`, max: ALL_HOURLY_MAX, windowMs: HOUR_MS },
  ];
  const overall = consumeAll(allBuckets, serverNow);
  if (overall) return overall;
  // Before any Firestore access, refuse when BOTH served kinds are exhausted (whatever the plan
  // decides is refused anyway). Counts nothing; the served-kind check follows the plan.
  const deltaWait = waitSeconds(bucketsFor(uid, false), serverNow);
  const fullWait = waitSeconds(bucketsFor(uid, true), serverNow);
  if (deltaWait !== null && fullWait !== null) return refusalFor(Math.min(deltaWait, fullWait));
  // Strict show-window read FIRST: a failure answers 503 before anything is created or written,
  // and the phone keeps the list it already holds.
  let context: CheckinContext;
  try {
    context = await getCheckinContext(serverNow);
  } catch (error) {
    console.error('[admin/door/manifest] Check-in context unavailable:', error);
    return json({ success: false, code: 'unavailable', error: 'Check-in failed. Please try again.' }, 503);
  }

  try {
    const store = createFirestoreManifestStore();
    // Decide full or delta ONCE, from what will be served (a key-parameter change turns a delta
    // request into a full list), count that against the limiter, then build exactly that plan.
    const plan = await planManifest(store, NATIONAL_SHOW_ID, since, serverNow);
    const limited = consumeAll(bucketsFor(uid, plan.cursor === null), serverNow);
    if (limited) return limited;
    const manifest = await buildManifest({
      store,
      plan,
      context,
      showId: NATIONAL_SHOW_ID,
      serverNow,
      since,
      // live-beta-split F4: a beta or local door lists test tickets as admissible; live and unknown
      // are live mode, the stricter side (unknown is refused with 503 before this point).
      liveMode: doorIsLiveMode(env),
      env,
      uid,
      // Row M15: the testing header and this environment's door-test entries; both null/empty
      // while testing is off, and on live inside the real show window.
      testing: createTestingSource({ env, serverNow, window: context.window }),
      testTickets: createTestTicketSource({ env }),
    });
    return json(manifest, 200);
  } catch (error) {
    console.error('[admin/door/manifest] Building the door list failed:', error);
    return json({ success: false, code: 'infra-error', error: 'Check-in failed. Please try again.' }, 500);
  }
}
