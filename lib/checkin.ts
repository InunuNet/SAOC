import { FieldValue, getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore';

import { normalizeManualBookingRef } from '@/lib/booking-ref';
import { initAdmin } from '@/lib/firebase-admin';
import { decideTestTicketAdmission } from '@/lib/checkin-test-ticket-guard';
import { decideDayAdmission } from '@/lib/checkin-day-policy';
import {
  buildAdmitFields,
  EVENT_ID_CONFLICT,
  readEventBinding,
  readEventStateForAdmission,
  writeEventBinding,
  type EventBinding,
} from '@/lib/door-offline/admit-write';
import { getCheckinContext, type CheckinContext } from '@/lib/checkin-context';
import { doorIsLiveMode, paymentRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import type { Ticket, TicketStatus, TicketType } from '@/types/index';

/**
 * F1 (ticketing-hardening) — server-only door-admission service.
 *
 * Extracted out of app/api/admin/checkin/route.ts for two reasons:
 *  1. the route only ever checked "already checked in", so a merely `reserved` ticket —
 *     created the instant a checkout is initiated, before PayFast confirms anything —
 *     opened the door, as did a paid ticket belonging to a different show;
 *  2. Firebase Auth is not provisioned on `saoc-webapp`, so no admin session cookie can
 *     be minted and the rules cannot be proved through the authenticated HTTP path.
 *     Callable without a session, they are proved directly against real Firestore.
 *
 * Decision table and ordering: contracts/golden/ticketing-hardening/
 * checkin-admission-rules.golden.md.
 */

const TICKETS_COLLECTION = 'tickets';

export type CheckinRefusalCode =
  | 'bad-request'
  | 'not-found'
  | 'wrong-show'
  | 'test_ticket'
  | 'unpaid'
  | 'void'
  | 'already-checked-in'
  | 'not_show_day'
  | 'wrong_day'
  | typeof EVENT_ID_CONFLICT;

export type CheckinResult =
  | { ok: true; ticket: Ticket; firstAdmission: boolean; day: string }
  | { ok: false; code: CheckinRefusalCode; httpStatus: number; error: string };

interface RefusalSpec {
  httpStatus: number;
  error: string;
}

/**
 * Short, plain door-staff copy — deliberately not Sanity-sourced. These strings are
 * read off a scanner screen in a queue, not authored content.
 */
export const REFUSALS: Record<CheckinRefusalCode, RefusalSpec> = {
  'bad-request': { httpStatus: 400, error: 'A booking reference is required.' },
  'not-found': { httpStatus: 404, error: 'Ticket not found' },
  'wrong-show': { httpStatus: 403, error: 'This ticket is not for this show.' },
  test_ticket: { httpStatus: 403, error: 'Test ticket — not valid for entry' },
  unpaid: { httpStatus: 403, error: 'This ticket has not been paid for.' },
  // Door plan F6: reuses the existing "unpaid" sentence. WORDING GAP (spec B9 G13): a distinct
  // sentence for a voided ticket is for the designer; none is invented here.
  void: { httpStatus: 403, error: 'This ticket has not been paid for.' },
  'already-checked-in': { httpStatus: 409, error: 'Already checked in' },
  not_show_day: { httpStatus: 403, error: 'The show is not open today.' },
  wrong_day: { httpStatus: 403, error: 'This ticket has no valid selected day. Please contact the ticket desk.' },
  // An event id that already admitted another ticket: the same refusal as a malformed request, no new sentence.
  [EVENT_ID_CONFLICT]: { httpStatus: 400, error: 'Invalid request body.' },
};

function refuse(code: CheckinRefusalCode): CheckinResult {
  return { ok: false, code, ...REFUSALS[code] };
}

function toTicket(id: string, data: FirebaseFirestore.DocumentData): Ticket {
  return {
    id,
    bookingRef: data['bookingRef'] as string,
    showId: data['showId'] as string,
    attendeeName: data['attendeeName'] as string,
    attendeeEmail: data['attendeeEmail'] as string,
    ticketType: data['ticketType'] as TicketType,
    status: data['status'] as TicketStatus,
    amount: data['amount'] as number,
    purchasedAt: (data['purchasedAt'] as Timestamp) ?? null,
    checkedInAt: (data['checkedInAt'] as Timestamp) ?? null,
    ...(data['chosenDay'] !== undefined ? { chosenDay: data['chosenDay'] as string | null } : {}),
    ...(data['checkIns'] !== undefined ? { checkIns: data['checkIns'] as Record<string, Timestamp> } : {}),
    m_payment_id: (data['m_payment_id'] as string) ?? null,
    pf_payment_id: (data['pf_payment_id'] as string) ?? null,
    orderId: (data['orderId'] as string) ?? null,
  };
}

/** The answer the first admission of this event gave, with no write. */
function replayResult(id: string, data: FirebaseFirestore.DocumentData, binding: EventBinding): CheckinResult {
  return { ok: true, firstAdmission: binding.firstAdmission, day: binding.day, ticket: toTicket(id, data) };
}

async function admit(
  transaction: Transaction,
  bookingRef: string,
  now: Date,
  context: CheckinContext | null,
  contextError: unknown,
  env: DeployEnv,
  eventId: string | null
): Promise<CheckinResult> {
  const db = getFirestore(initAdmin());
  const snapshot = await transaction.get(
    db.collection(TICKETS_COLLECTION).where('bookingRef', '==', bookingRef).limit(1)
  );
  if (snapshot.empty) {
    // A binding means this event id already admitted a ticket: it may not now be audited as a
    // not-found. No ticket path equals '', so any binding reads as a conflict (nothing claimed).
    if (eventId !== null && (await readEventBinding(transaction, db, eventId, '')).kind !== 'free') {
      return refuse(EVENT_ID_CONFLICT);
    }
    return refuse('not-found');
  }

  const doc = snapshot.docs[0];
  const data = doc.data();

  // Every decision that depends on the request's environment comes BEFORE the binding read and the
  // replay return, so a replay can never hand an admitted answer to a door whose environment would
  // refuse or not see the ticket (a ticket admitted on one host, replayed with the same event id
  // from the other). A refused scan reads no binding and writes nothing.
  //
  // Split F5, DR4: a door that is not live (beta or local; unknown too, if it ever got here) never
  // sees a live ticket (or an unclassifiable one): it reads as not found, before any other reason.
  // An unknown request does not reach this point: the route refuses it first
  // (doorRefusesEnvironment, 503, nothing read or written). The live door refuses a beta ticket
  // with its own test_ticket answer below.
  if (env !== 'live' && !paymentRecordVisibleIn(env, data['issuedInTestMode'])) {
    return refuse('not-found');
  }

  if ((data['showId'] as string) !== NATIONAL_SHOW_ID) return refuse('wrong-show');

  if (decideTestTicketAdmission({
    issuedInTestMode: data['issuedInTestMode'],
    // live-beta-split F4: only a beta door admits test tickets; live rejects them.
    liveMode: doorIsLiveMode(env),
  }) === 'reject_test_ticket') return refuse('test_ticket');

  // The event id is bound to ONE ticket inside this transaction (door-offline/event-binding.ts): the
  // same ticket is an idempotent replay with its first answer, any other ticket is refused.
  const binding = eventId === null ? null : await readEventStateForAdmission(transaction, db, eventId, doc.ref.path);
  if (binding?.kind === 'conflict') return refuse(EVENT_ID_CONFLICT);
  if (binding?.kind === 'replay') return replayResult(doc.id, data, binding.binding);

  // Door plan F6: a voided ticket (voidedAt set by POST /api/admin/tickets/void) is refused after
  // the test-ticket check and before the day rules, whatever its status or days.
  if (data['voidedAt'] !== undefined && data['voidedAt'] !== null) return refuse('void');

  if (contextError) throw contextError;
  if (!context) throw new Error('Check-in context unavailable');
  const firstStamp = data['checkedInAt'];
  const firstDate = firstStamp && typeof firstStamp.toDate === 'function' ? firstStamp.toDate() : null;
  const decision = decideDayAdmission({
    ticket: {
      ticketType: data['ticketType'], status: data['status'], chosenDay: data['chosenDay'],
      checkIns: data['checkIns'], checkedInAt: firstDate,
    },
    now, window: context.window,
    requiresDaySelection: context.daySelectionTypes.includes(data['ticketType'] as string),
    excludedDays: Object.hasOwn(context.excludedDaysByType, data['ticketType'] as string)
      ? context.excludedDaysByType[data['ticketType'] as string]
      : null,
  });
  if (!decision.ok) return decision;

  // The same write shape the offline upload uses (lib/door-offline/admit-write.ts). The event id,
  // when the phone sent one, lands in the SAME transaction so an upload of that event is a no-op.
  const fields = buildAdmitFields(data, decision.day, now, eventId);
  // doorUpdatedAt is the delta cursor for door phones: server time, never the app clock.
  transaction.update(doc.ref, { ...fields, doorUpdatedAt: FieldValue.serverTimestamp() });
  if (eventId !== null) {
    writeEventBinding(transaction, db, eventId, {
      ticketPath: doc.ref.path, day: decision.day, firstAdmission: decision.firstAdmission,
    });
  }

  return { ok: true, firstAdmission: decision.firstAdmission, day: decision.day,
    ticket: { ...toTicket(doc.id, data), status: 'checked-in', checkedInAt: fields.checkedInAt, checkIns: fields.checkIns } };
}

/**
 * Admit a ticket at the door, exactly once. The fresh read, the decision and the write
 * all happen inside one transaction, so two concurrent scans of the same paid ticket
 * admit once: the loser re-runs against committed state and reports 'already-checked-in'
 * without touching the winner's timestamp. No network calls other than Firestore happen
 * inside the transaction — Firestore retries the body.
 */
export async function checkInByBookingRef(
  bookingRef: unknown,
  env: DeployEnv,
  deps?: { now?: () => Date; getContext?: (now: Date) => Promise<CheckinContext>; eventId?: string | null }
): Promise<CheckinResult> {
  if (typeof bookingRef !== 'string' || bookingRef.trim().length === 0) {
    return refuse('bad-request');
  }

  const now = deps?.now?.() ?? new Date();
  let context: CheckinContext | null = null;
  let contextError: unknown = null;
  try {
    context = await (deps?.getContext ?? getCheckinContext)(now);
  } catch (error) {
    contextError = error;
  }
  const db = getFirestore(initAdmin());
  const eventId = deps?.eventId ?? null;
  return db.runTransaction((transaction) =>
    admit(transaction, normalizeManualBookingRef(bookingRef), now, context, contextError, env, eventId)
  );
}
