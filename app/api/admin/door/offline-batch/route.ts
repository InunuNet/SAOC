import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { invalidAdminBodyResponse, readAdminJsonObject } from '@/lib/admin-json-body';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { createFirestoreCheckinAttemptsStore } from '@/lib/checkin-audit-store';
import { getCheckinContext, type CheckinContext } from '@/lib/checkin-context';
import { deployEnvForHeaders } from '@/lib/checkin-testing/request';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { auditNotAuthorizedAttempt } from '@/lib/checkin-unauth-audit';
import { parseOfflineBatch } from '@/lib/door-offline/batch-parse';
import { processQueuedEvent, type BatchContext, type EventResult } from '@/lib/door-offline/batch-process';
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
/** A list older than this cannot lower the clamp, so a phone cannot back-date an admission. */
const MAX_QUEUE_AGE_MS = 48 * 60 * 60 * 1000;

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

function tooLarge(request: Request): boolean {
  const declared = Number(request.headers.get('content-length') ?? '0');
  return Number.isFinite(declared) && declared > MAX_BODY_BYTES;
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

  if (tooLarge(request)) return invalidAdminBodyResponse();
  const parsedBody = await readAdminJsonObject(request);
  if (!parsedBody.ok) return invalidAdminBodyResponse();
  const batch = parseOfflineBatch(parsedBody.body);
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
    return json({ success: false, code: 'unavailable', error: 'Upload unavailable. Try again.' }, 503);
  }

  const env = deployEnvForHeaders(request.headers);
  const ctx: BatchContext = {
    context,
    showId: NATIONAL_SHOW_ID,
    liveMode: !isTicketingTestMode(),
    env,
    testing: await getCheckinTestingState(env, uploadServerNow),
    uploadServerNow,
    uploaderUid: session.decodedToken.uid,
  };
  const oldest = uploadServerNow.getTime() - MAX_QUEUE_AGE_MS;

  const results: EventResult[] = [];
  for (const event of batch.events) {
    const bounded = {
      ...event,
      manifestServerNow: new Date(Math.max(event.manifestServerNow.getTime(), oldest)),
    };
    try {
      results.push(await processQueuedEvent(bounded, ctx));
    } catch (error) {
      // Stop at the first fault: the phone keeps this event and every later one queued and retries.
      console.error('[admin/door/offline-batch] Event failed:', {
        operation: 'reconcile queued event',
        eventId: event.eventId,
        exceptionType: error instanceof Error ? error.name : typeof error,
      });
      return json({ success: false, code: 'infra-error', error: 'Upload failed. Try again.', results }, 500);
    }
  }
  return json({ success: true, serverNow: uploadServerNow.toISOString(), results }, 200);
}
