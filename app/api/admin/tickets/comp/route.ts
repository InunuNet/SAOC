import { Timestamp } from 'firebase-admin/firestore';
import { NextResponse } from 'next/server';

import { getAdminSession, hasCapability } from '@/lib/admin-auth';
import { generateBookingRef } from '@/lib/booking-ref';
import { getCheckinContext, type CheckinContext } from '@/lib/checkin-context';
import { resolveCompChosenDay } from '@/lib/comp-chosen-day';
import { assertCompFitsStock, CompOverCapacityError, resolveCompStockPlan } from '@/lib/comp-stock';
import { buildCompOrderInput } from '@/lib/comp-tickets';
import { deliverConfirmationEmailAfterCommit, sendConfirmationEmail } from '@/lib/confirmation-email';
import {
  compFingerprint,
  compOrderIdForKey,
  compStoredKey,
  findExistingComp,
  isValidCompKey,
  type ExistingComp,
} from '@/lib/comp-idempotency';
import { recordCompReceiptTimedOut } from '@/lib/comp-receipt-record';
import { CONTACT_FIELD_MAX_LENGTHS } from '@/lib/contact-input';
import { createOrderWithPosition } from '@/lib/orders';
import { issuedInTestModeFor, type DeployEnv } from '@/lib/deploy-env';
import { ReceiptSendTimeoutError, recordReceiptOutcome } from '@/lib/receipt-record';
import { withReceiptSendCap } from '@/lib/receipt-send-cap';
import { safeErrorType } from '@/lib/safe-log';
import { buildCompEmailFields } from '@/lib/ticket-order-fields';
import { currentPaymentMode, requestHostContext } from '@/lib/request-deploy-env';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { invalidAdminBodyResponse, readAdminJsonObject } from '@/lib/admin-json-body';

/**
 * F8 (ticketing-foundation) — comp-ticket issuance endpoint (spec §4.5). Gated on
 * `getAdminSession()` FIRST (401/403 on session failure, identical shape to the existing
 * checkin route), THEN `hasCapability(decoded, showId, 'issue-comp', ...)` (403 on
 * capability failure) — a missing capability is checked as a distinct step from session
 * validity, not collapsed into it. On success: `buildCompOrderInput()` then
 * `createOrderWithPosition()`, with no `deps` override — production always uses the real
 * Firestore default. See contracts/golden/ticketing-f8-comp-tickets/README.md.
 *
 * ticketing-show-window-lookup — `hasCapability()` now receives a REAL `lookupShowWindow`,
 * sourced from `resolveShowWindowLookup()` (lib/show-window-lookup.ts). Omitting `opts`
 * here (as this route did before this contract) silently refuses every per-show capability
 * grant regardless of what the token's `roles` claim actually holds — only an org-wide `'*'`
 * grant would ever work. See contracts/golden/ticketing-show-window-lookup/README.md for the
 * full decision record.
 *
 * Body validation (showId/attendeeName/attendeeEmail/ticketType) is this route's own
 * responsibility, mirroring checkout's `isValidCheckoutBody` discipline
 * (app/api/tickets/checkout/route.ts) — it is not separately contract-tested beyond A8's
 * fail-closed HTTP round trip.
 *
 * Never imports, calls, or modifies app/api/tickets/itn/route.ts — amount-0 never enters
 * it (spec §4.5, mission Decision 2).
 */

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface ValidCompBody {
  showId: string;
  attendeeName: string;
  attendeeEmail: string;
  ticketType: string;
  chosenDay?: string;
  idempotencyKey: string;
}

interface CompRequestBody {
  showId?: unknown;
  attendeeName?: unknown;
  attendeeEmail?: unknown;
  ticketType?: unknown;
  /** Required for a day-selection type (Day Pass), refused for any other. */
  chosenDay?: unknown;
  /** One client-generated key per form submission (lib/comp-idempotency.ts). */
  idempotencyKey?: unknown;
}

function isValidCompBody(body: CompRequestBody): body is ValidCompBody {
  return (
    // showId must be the known pinned nationalShow singleton id — same posture as
    // checkout's isValidCheckoutBody, since hasCapability() below scopes its per-show
    // grant lookup by this exact value.
    typeof body.showId === 'string' &&
    body.showId === NATIONAL_SHOW_ID &&
    typeof body.attendeeName === 'string' &&
    body.attendeeName.trim().length > 0 &&
    // Same bounds as checkout's parseAttendee (lib/contact-input.ts), so a comp stores nothing a
    // purchase could not.
    body.attendeeName.length <= CONTACT_FIELD_MAX_LENGTHS.name &&
    typeof body.attendeeEmail === 'string' &&
    EMAIL_PATTERN.test(body.attendeeEmail) &&
    body.attendeeEmail.length <= CONTACT_FIELD_MAX_LENGTHS.email &&
    typeof body.ticketType === 'string' &&
    body.ticketType.trim().length > 0 &&
    isValidCompKey(body.idempotencyKey) &&
    (body.chosenDay === undefined || typeof body.chosenDay === 'string')
  );
}

export async function POST(request: Request): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const session = await getAdminSession();
  if (!session.ok) {
    const status = session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403;
    return NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status });
  }

  const parsedBody = await readAdminJsonObject(request);
  if (!parsedBody.ok) {
    console.error('[admin/tickets/comp] Failed to parse request body:', parsedBody.reason);
    return invalidAdminBodyResponse();
  }
  const body: CompRequestBody = parsedBody.body;

  if (!isValidCompBody(body)) {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }

  // A missing capability is checked as a distinct step from session validity, not
  // collapsed into it — a signed-in admin with no 'issue-comp' grant is refused here,
  // never earlier. lookupShowWindow is the real, cache-backed, Sanity-derived show-window
  // lookup (lib/show-window-lookup.ts) — omitting it would silently refuse every per-show
  // capability grant regardless of the token's roles claim (see
  // contracts/golden/ticketing-show-window-lookup/README.md).
  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(body.showId, now);
  if (!hasCapability(session.decodedToken, body.showId, 'issue-comp', { now, lookupShowWindow })) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const issuedByEmail = session.decodedToken.email;
  if (!issuedByEmail) {
    // Every real admin session already requires a verified email (isAdminToken), so this
    // is unreachable in production — fail closed rather than attribute a comp to nobody.
    console.error('[admin/tickets/comp] Admin session has no email; refusing to attribute a comp.');
    return NextResponse.json({ error: 'Unable to attribute this comp.' }, { status: 500 });
  }

  // live-beta-split F4: a comp is stamped by the payment mode of the request environment, exactly
  // like checkout. 'off' (live with the launch flag unset, or an unknown host) refuses with the
  // existing gateway body before any write; sandbox (beta, local) issues a test-stamped comp.
  const { env } = await requestHostContext();
  const paymentMode = currentPaymentMode(env);
  if (paymentMode === 'off') {
    console.error('[admin/tickets/comp] Payments are off for this environment.', { env });
    return NextResponse.json(
      { error: 'Payment gateway is not configured. Please try again later.' },
      { status: 500 }
    );
  }

  // Idempotent issuing: a repeated key returns the comp already written for it (no new write, no
  // second email, no capacity check), so a retry after a lost answer cannot issue twice.
  // The key is bound to what was asked for (environment, issuer, ticket, day, attendee): the same
  // key with a different request is a conflict (409, nothing written), never the first comp.
  const orderId = compOrderIdForKey(body.idempotencyKey);
  const fingerprint = compFingerprint({
    env,
    issuerUid: session.decodedToken.uid,
    ticketType: body.ticketType,
    chosenDay: body.chosenDay ?? null,
    attendeeName: body.attendeeName,
    attendeeEmail: body.attendeeEmail,
  });
  const existing = await findExistingComp(orderId);
  if (existing) return replayResponse(existing, fingerprint);

  // T-BUG 9: the same show window and day-selection traits the door decides with, so a comp this
  // route accepts is a comp the door admits. A failed read is a server fault, never a guess.
  let context: CheckinContext;
  try {
    context = await getCheckinContext(now);
  } catch (error) {
    console.error('[admin/tickets/comp] Failed to read the show window or ticket traits:', error);
    return NextResponse.json({ error: 'Failed to issue comp ticket. Please try again.' }, { status: 500 });
  }
  const day = resolveCompChosenDay(body.ticketType, body.chosenDay, context, now);
  if (!day.ok) {
    return NextResponse.json({ error: day.error }, { status: 400 });
  }

  // Codex round 1: the same catalogue and capacity gates a purchase passes. An unknown or inactive
  // type is refused here; the seat count itself runs inside the write transaction below.
  const stock = await resolveCompStockPlan({
    ticketType: body.ticketType,
    chosenDay: day.chosenDay,
    paymentsLive: paymentMode !== 'sandbox',
  });
  if (!stock.ok) {
    return NextResponse.json({ error: stock.error }, { status: stock.status });
  }

  const built = buildCompOrderInput({
    issuedInTestMode: issuedInTestModeFor(paymentMode),
    showId: body.showId,
    attendeeName: body.attendeeName,
    attendeeEmail: body.attendeeEmail,
    ticketType: body.ticketType,
    chosenDay: day.chosenDay,
    issuedByEmail,
    orderId,
    idempotencyKey: compStoredKey(body.idempotencyKey, fingerprint),
    bookingRef: generateBookingRef(),
    now: new Date(),
  });

  try {
    const result = await createOrderWithPosition(built, {
      beforeWrite: (transaction) => assertCompFitsStock(stock.plan, built.showId, transaction, env),
    });
    const emailSent = await deliverCompEmail(result.orderId, built, env);
    return NextResponse.json(
      { success: true, orderId: result.orderId, bookingRef: built.bookingRef, emailSent },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof CompOverCapacityError) {
      console.error('[admin/tickets/comp] over-capacity for types:', error.ticketTypes);
      return NextResponse.json(
        { error: 'This ticket type is sold out.', ticketTypes: error.ticketTypes },
        { status: 409 }
      );
    }
    // A concurrent submit with the same key may have written the order first: answer with it.
    const raced = await findExistingComp(orderId).catch(() => null);
    if (raced) return replayResponse(raced, fingerprint);
    console.error('[admin/tickets/comp] Failed to write comp order/position pair:', error);
    return NextResponse.json({ error: 'Failed to issue comp ticket. Please try again.' }, { status: 500 });
  }
}

function replayResponse(existing: ExistingComp, fingerprint: string): NextResponse {
  if (existing.fingerprint !== fingerprint) {
    return NextResponse.json(
      { error: 'This submission key was already used for a different comp.' },
      { status: 409 }
    );
  }
  return NextResponse.json(
    {
      success: true,
      orderId: existing.orderId,
      bookingRef: existing.bookingRef,
      emailSent: existing.emailSent,
      replayed: true,
    },
    { status: 201 }
  );
}

/**
 * T-BUG 9: sends the attendee the same confirmation a paid order gets (QR, PDF, order mail), after
 * the comp is committed. A failed send is logged by error type only and reported as `false`; the
 * comp stays issued and the booking reference stays available to the admin. The comp has no
 * recovery token (none is minted for a comp), so the mail carries no recovery link.
 */
async function deliverCompEmail(
  orderId: string,
  built: ReturnType<typeof buildCompOrderInput>,
  env: DeployEnv
): Promise<boolean> {
  let sent = true;
  let sendError: unknown;
  // A send that outlives its cap may still deliver. The late outcome corrects the record, but only
  // after the timed_out write has landed, so the final state is the real one.
  let timedOutRecorded: () => void = () => undefined;
  const timedOutGate = new Promise<void>((resolve) => {
    timedOutRecorded = resolve;
  });
  const correctLate = (error: unknown | null): void => {
    void timedOutGate.then(() =>
      recordReceiptOutcome({ orderId, now: Timestamp.now(), failed: error !== null, error })
    );
  };
  await deliverConfirmationEmailAfterCommit(
    () =>
      // Bounded: a send that never settles is recorded as timed out and the admin still gets an
      // answer (emailSent: false).
      withReceiptSendCap(
        () =>
          sendConfirmationEmail({
            env,
            orderId,
            buyerEmail: built.buyerEmail,
            buyerName: built.buyerName,
            recoveryToken: null,
            positions: [
              {
                bookingRef: built.bookingRef,
                attendeeName: built.attendeeName,
                ticketType: built.ticketType,
                chosenDay: built.chosenDay ?? null,
              },
            ],
            ...buildCompEmailFields(built.chosenDay ?? null),
          }),
        correctLate
      ),
    (error) => {
      sent = false;
      sendError = error;
      console.error('[admin/tickets/comp] Confirmation email failed — comp already issued', {
        orderId,
        error: safeErrorType(error),
      });
    }
  );
  // The same outcome record the paid path writes (best effort, never throws), so a failed comp
  // email is visible on the order after the admin's one-time notice is gone. A timeout is recorded
  // as 'timed_out', not 'failed': the mail may still have been delivered.
  if (sendError instanceof ReceiptSendTimeoutError) {
    await recordCompReceiptTimedOut(orderId, Timestamp.now());
    timedOutRecorded();
  } else {
    await recordReceiptOutcome({ orderId, now: Timestamp.now(), failed: !sent, error: sendError });
  }
  return sent;
}
