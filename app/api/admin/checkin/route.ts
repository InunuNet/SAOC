import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { checkInByBookingRef, type CheckinRefusalCode } from '@/lib/checkin';
import type { DeployEnv } from '@/lib/checkin-testing/env';
import { doorRefusesEnvironment } from '@/lib/deploy-env';
import {
  logAuditWriteFailure,
  recordCheckinAttempt,
  type CheckinAttemptOutcome,
} from '@/lib/checkin-audit';
import { createFirestoreCheckinAttemptsStore } from '@/lib/checkin-audit-store';
import { testScanReference } from '@/lib/booking-ref-normalize';
import { recordDoorTestAttempt } from '@/lib/checkin-testing/test-audit';
import { checkInTestTicket } from '@/lib/checkin-testing/test-checkin';
import { deployEnvForHeaders } from '@/lib/checkin-testing/request';
import { auditNotAuthorizedAttempt } from '@/lib/checkin-unauth-audit';
import { checkinEnvFor } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { readAdminJsonObject } from '@/lib/admin-json-body';
import { createAttemptWithId } from '@/lib/door-offline/attempt-store';
import { EVENT_ID_CONFLICT } from '@/lib/door-offline/admit-write';
import { isDecidedOutcome,parseDeviceId, parseEventId } from '@/lib/door-offline/offline-audit';
import type { AppendOnlyCheckinAttemptsStore } from '@/lib/checkin-audit';

/**
 * Door check-in endpoint. Auth only — every admission rule lives in lib/checkin.ts
 * (contracts/golden/ticketing-hardening/checkin-admission-rules.golden.md), so the
 * decision table cannot drift between the scanner and anything else that admits a
 * ticket. Nothing is read from or written to Firestore before auth passes.
 *
 * F7 (ticketing-foundation) adds an append-only checkinAttempts audit record for every
 * outcome below (contracts/golden/ticketing-f7-checkin-audit/README.md). A signed-in admin
 * without the `scan-checkin` capability (door-staff, manager and owner hold it) is refused 403
 * and audited as 'not-authorized', exactly like a failed session. Nothing is read from or
 * written to Firestore for admission before both checks pass.
 */

/** Maps lib/checkin.ts's refusal codes onto F7's honestly-wider outcome
 *  enum — 'bad-request' becomes 'malformed' (see golden README "Judgement call 1"); every
 *  other name is unchanged. */
const REFUSAL_CODE_TO_OUTCOME: Record<CheckinRefusalCode, CheckinAttemptOutcome> = {
  'bad-request': 'malformed',
  'not-found': 'not-found',
  'wrong-show': 'wrong-show',
  test_ticket: 'test_ticket',
  unpaid: 'unpaid',
  void: 'void',
  'already-checked-in': 'already-checked-in',
  not_show_day: 'not_show_day',
  wrong_day: 'wrong_day',
  // Decided nothing: audited as malformed under a fresh id, so the event id stays bound to its ticket.
  [EVENT_ID_CONFLICT]: 'malformed',
};

/** An append-only store that writes under the phone's event id; a repeat is a no-op, not an error. */
function createEventIdStore(eventId: string): AppendOnlyCheckinAttemptsStore {
  return {
    async addCheckinAttempt(record) {
      await createAttemptWithId(eventId, record);
      return { id: eventId };
    },
  };
}

/** Refuses the request as 'not-authorized': audits the attempt (never throwing, and skipped once
 *  this IP is over the per-IP limit, see lib/checkin-unauth-audit.ts) and answers. */
async function refuseNotAuthorized(request: Request, status: 401 | 403): Promise<NextResponse> {
  const error = status === 401 ? 'Unauthorized' : 'Forbidden';
  await auditNotAuthorizedAttempt({
    headers: request.headers,
    store: createFirestoreCheckinAttemptsStore(),
    error,
  });
  return NextResponse.json({ success: false, code: 'not-authorized', error }, { status });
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

  // First decision after authentication: an unknown environment admits nothing and writes nothing
  // (no audit row), for a real reference and a test reference alike.
  const env = deployEnvForHeaders(request.headers);
  if (doorRefusesEnvironment(env)) {
    console.error('[admin/checkin] Unknown deploy environment:', { operation: 'resolve deploy environment' });
    return NextResponse.json(
      { success: false, code: 'unavailable', error: 'Check-in failed. Please try again.' },
      { status: 503 }
    );
  }

  const scannedByUid = session.decodedToken.uid;
  const store = createFirestoreCheckinAttemptsStore();

  /** Writes one audit record OUTSIDE the checkin transaction (golden README "Judgement call
   *  2") and never blocks the response on it — a failed write is logged loudly, never thrown. */
  let eventId: string | null = null;
  let deviceId: string | null = null;

  async function audit(
    outcome: CheckinAttemptOutcome,
    bookingRef: string | null,
    showId: string | null,
    orderId: string | null,
    refusalReason: string | null
  ): Promise<void> {
    const input = {
      bookingRef,
      showId,
      orderId,
      outcome,
      refusalReason,
      scannedByUid,
      deviceId,
      now: new Date(),
    };
    // A scan that carries an event id is audited under that id, so the phone's later upload of the
    // same event finds it and records nothing twice (offline-door-checkin B3).
    // Only a DECIDED outcome takes the id: an infra-error or malformed attempt decided nothing and
    // must leave the id free for the phone's queued upload (D1).
    const auditResult = await recordCheckinAttempt(
      eventId === null || !isDecidedOutcome(outcome) ? store : createEventIdStore(eventId),
      input
    );
    if (!auditResult.recorded) {
      logAuditWriteFailure({ bookingRef, showId, outcome, error: auditResult.error });
    }
  }

  const parsedBody = await readAdminJsonObject(request);
  if (!parsedBody.ok) {
    console.error('[admin/checkin] Failed to parse request body:', parsedBody.reason);
    await audit('malformed', null, null, null, 'Invalid request body.');
    return NextResponse.json({ success: false, code: 'bad-request', error: 'Invalid request body.' }, { status: 400 });
  }

  const body: { bookingRef?: unknown; eventId?: unknown; deviceId?: unknown } = parsedBody.body;
  const bookingRef = typeof body.bookingRef === 'string' ? body.bookingRef.trim() : null;
  // Optional, but never half-valid: a value that is present and malformed is refused.
  eventId = body.eventId === undefined ? null : parseEventId(body.eventId);
  deviceId = body.deviceId === undefined ? null : parseDeviceId(body.deviceId);
  if ((body.eventId !== undefined && eventId === null) || (body.deviceId !== undefined && deviceId === null)) {
    eventId = null; // a refused request must not claim the event's audit id
    await audit('malformed', null, null, null, 'bad-request');
    return NextResponse.json({ success: false, code: 'bad-request', error: 'Invalid request body.' }, { status: 400 });
  }

  // A TEST reference never reaches the real path: it is decided against doorTestTickets only and
  // audited in doorTestAttempts only (offline-door-checkin T3). Any other value, including a
  // malformed TEST-looking one, goes to the real path, which never reads the test collections.
  // The branch uses the SAME normalisation as the real lookup (case, O to 0, I and L to 1), so the
  // two paths are mutually exclusive: what normalises to the test form is only ever a test scan.
  // The event id rides along so the door-test path audits and deduplicates under it (main's side).
  const testRef = bookingRef === null ? null : testScanReference(bookingRef);
  if (testRef !== null) return handleTestScan(env, testRef, scannedByUid, eventId);

  let result: Awaited<ReturnType<typeof checkInByBookingRef>>;
  try {
    result = await checkInByBookingRef(body.bookingRef, {
      eventId,
      env: checkinEnvFor(hostContextOfHeaders(request.headers).env),
    });
  } catch (error) {
    console.error('[admin/checkin] Check-in failed:', error);
    // 'infra-error' (golden README "A third addition") — checkInByBookingRef() threw for a
    // reason unrelated to any admission decision (e.g. a Firestore outage mid-transaction).
    // bookingRef and showId are both known here (parsed above, scoped to the only show this
    // door ever checks in for); orderId is null — the throw happened before any position could
    // be resolved. Wrapped in its own try/catch, on top of recordCheckinAttempt()'s own
    // never-throws guarantee (A6): a logging fault here must never stop this 500 from being
    // sent to a door scanner that is already failing.
    try {
      await audit('infra-error', bookingRef, NATIONAL_SHOW_ID, null, 'Check-in failed. Please try again.');
    } catch (auditError) {
      console.error('[admin/checkin] Unexpected audit failure on infra-error path:', auditError);
    }
    return NextResponse.json(
      { success: false, code: 'infra-error', error: 'Check-in failed. Please try again.' },
      { status: 500 }
    );
  }

  if (!result.ok) {
    const outcome = REFUSAL_CODE_TO_OUTCOME[result.code];
    // Nothing beyond the refusal code itself is resolvable here without widening
    // lib/checkin.ts's CheckinResult shape (out of F7's minimal scope): the show a
    // 'wrong-show'/'unpaid'/'already-checked-in' refusal was decided against is always
    // NATIONAL_SHOW_ID (the only show this door ever checks in for); 'not-found' and
    // 'malformed' never resolved a ticket at all, so showId stays null.
    const showId = outcome === 'not-found' || outcome === 'malformed' ? null : NATIONAL_SHOW_ID;
    await audit(outcome, bookingRef, showId, null, result.error);
    return NextResponse.json(
      { success: false, code: result.code, error: result.error, serverNow: new Date().toISOString() },
      { status: result.httpStatus }
    );
  }

  await audit(
    'admit',
    result.ticket.bookingRef,
    result.ticket.showId,
    result.ticket.orderId,
    null
  );
  // Trimmed: the scanner needs the attendee line and the clock, not the buyer's email or payment ids.
  const { attendeeName, ticketType, bookingRef: ref, checkIns } = result.ticket;
  return NextResponse.json({
    success: true,
    firstAdmission: result.firstAdmission,
    serverNow: new Date().toISOString(),
    ticket: {
      attendeeName,
      ticketType,
      bookingRef: ref,
      day: result.day,
      checkInDays: checkIns ? Object.keys(checkIns).sort() : [result.day],
    },
  });
}

async function handleTestScan(
  env: DeployEnv,
  bookingRef: string,
  scannedByUid: string,
  eventId: string | null
): Promise<NextResponse> {
  const now = new Date();
  try {
    const result = await checkInTestTicket(bookingRef, env, now, { eventId });
    await recordDoorTestAttempt({
      env,
      bookingRef,
      outcome: result.ok ? 'admit' : REFUSAL_CODE_TO_OUTCOME[result.code],
      refusalReason: result.ok ? null : result.error,
      scannedByUid,
      now,
      eventId,
    });
    if (!result.ok) {
      return NextResponse.json(
        { success: false, code: result.code, error: result.error },
        { status: result.httpStatus }
      );
    }
    return NextResponse.json({
      success: true,
      test: true,
      ticket: result.ticket,
      firstAdmission: result.firstAdmission,
    });
  } catch (error) {
    console.error('[admin/checkin] Test check-in failed:', {
      operation: 'door-test check-in',
      env,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json(
      { success: false, code: 'infra-error', error: 'Check-in failed. Please try again.' },
      { status: 500 }
    );
  }
}
