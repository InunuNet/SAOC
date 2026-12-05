import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { invalidAdminBodyResponse } from '@/lib/admin-json-body';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { createFirestoreCheckinAttemptsStore } from '@/lib/checkin-audit-store';
import { getCheckinContext, type CheckinContext } from '@/lib/checkin-context';
import { deployEnvForHeaders } from '@/lib/checkin-testing/request';
import { checkinEnvFor } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { auditNotAuthorizedAttempt } from '@/lib/checkin-unauth-audit';
import { doorRefusesEnvironment } from '@/lib/deploy-env';
import { parseOfflineBatch } from '@/lib/door-offline/batch-parse';
import { loadDoorVerifiers, processQueuedEvent, type BatchContext, type DoorVerifiers, type EventResult } from '@/lib/door-offline/batch-process';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { isTicketingTestMode } from '@/lib/ticketing-test-mode';

/**
 * Door phone upload of admissions queued while offline (docs/door-offline-batch.md). Same gate as
 * POST /api/admin/checkin: cross-site guard, valid admin session, `scan-checkin` capability, all
 * before any read. Each event is reconciled in its own transaction and is never refused for a
 * conflict: the person is already inside, so the server records what it found.
 */

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
/** 200 events of about 400 bytes each; anything near this is not a door phone. */
const MAX_BODY_BYTES = 256 * 1024;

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Per signed-in account, not per IP (a venue's phones share one address). A phone syncing a day's
 * queue sends at most one request per 200 events: even 2,000 admissions is 10 requests, and a
 * flaky link retrying with backoff stays well under 30 in 10 minutes (one every 20 s). A looping
 * account hits the cap after 30 requests. Same per-instance in-memory limiter as the other
 * routes (lib/public-form-rate-limit.ts states its known limit).
 */
export const OFFLINE_BATCH_RATE_LIMIT_MAX_REQUESTS = 30;
export const OFFLINE_BATCH_RATE_LIMIT_WINDOW_MS = 600_000;
// Above the cap, so trimming never lowers an account's in-window count below it.
const RATE_STORE_MAX_ATTEMPTS_PER_KEY = OFFLINE_BATCH_RATE_LIMIT_MAX_REQUESTS * 2;
const rateAttempts = createAttemptStore(
  OFFLINE_BATCH_RATE_LIMIT_WINDOW_MS,
  undefined,
  RATE_STORE_MAX_ATTEMPTS_PER_KEY
);

function rateLimited(uid: string, now: Date): NextResponse | null {
  const limit = consumeRateLimit(
    { now, ...scopeAttemptsToRequest(rateAttempts) },
    `door-offline-batch:${uid}`,
    OFFLINE_BATCH_RATE_LIMIT_MAX_REQUESTS,
    OFFLINE_BATCH_RATE_LIMIT_WINDOW_MS
  );
  if (limit.allowed) return null;
  return NextResponse.json(
    { success: false, code: 'rate-limited', error: 'Too many attempts. Please try again later.' },
    { status: 429, headers: { ...NO_STORE_HEADERS, 'Retry-After': String(limit.retryAfterSeconds) } }
  );
}

export async function POST(request: Request) {
  const crossSite = refuseCrossSiteAdminRequest(request);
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

  // First decision after authentication: an unknown environment decides, writes and purges
  // nothing, so the phone keeps its whole queue and retries (before any read or parse).
  const env = deployEnvForHeaders(request.headers);
  if (doorRefusesEnvironment(env)) {
    console.error('[admin/door/offline-batch] Unknown deploy environment:', {
      operation: 'resolve deploy environment',
    });
    return json({ success: false, code: 'unavailable', error: 'Check-in failed. Please try again.' }, 503);
  }

  const limited = rateLimited(session.decodedToken.uid, new Date());
  if (limited) return limited;

  // Streamed and counted as it arrives, so a chunked body is bounded as well as a declared one.
  const parsedBody = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsedBody.ok || !isPlainObject(parsedBody.value)) return invalidAdminBodyResponse();
  const batch = parseOfflineBatch(parsedBody.value);
  if (!batch.ok) return invalidAdminBodyResponse();

  const uploadServerNow = new Date();
  let context: CheckinContext;
  try {
    context = await getCheckinContext(uploadServerNow);
  } catch (error) {
    console.error('[admin/door/offline-batch] Check-in context unavailable:', {
      operation: 'read check-in context',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return json({ success: false, code: 'unavailable', error: 'Check-in failed. Please try again.' }, 503);
  }

  let verifiers: DoorVerifiers;
  try {
    verifiers = await loadDoorVerifiers(NATIONAL_SHOW_ID);
  } catch (error) {
    console.error('[admin/door/offline-batch] Verification inputs unavailable:', {
      operation: 'read door verification inputs',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return json({ success: false, code: 'unavailable', error: 'Check-in failed. Please try again.' }, 503);
  }

  const ctx: BatchContext = {
    context,
    showId: NATIONAL_SHOW_ID,
    liveMode: !isTicketingTestMode(),
    env,
    ticketEnv: checkinEnvFor(hostContextOfHeaders(request.headers).env),
    testing: await getCheckinTestingState(env, uploadServerNow),
    uploadServerNow,
    uploaderUid: session.decodedToken.uid,
    verifiers,
  };

  const results: EventResult[] = [];
  for (const event of batch.events) {
    try {
      results.push(await processQueuedEvent(event, ctx));
    } catch (error) {
      // Stop at the first fault: the phone keeps this event and every later one queued and retries.
      console.error('[admin/door/offline-batch] Event failed:', {
        operation: 'reconcile queued event',
        eventId: event.eventId,
        exceptionType: error instanceof Error ? error.name : typeof error,
      });
      return json({ success: false, code: 'infra-error', error: 'Check-in failed. Please try again.', results }, 500);
    }
  }
  return json({ success: true, serverNow: uploadServerNow.toISOString(), results }, 200);
}
