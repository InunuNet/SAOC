import { FieldValue, getFirestore, Timestamp, type DocumentData } from 'firebase-admin/firestore';

import { normalizeManualBookingRef } from '@/lib/booking-ref';
import { paymentRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

/**
 * Door plan F6 (offline-door-checkin spec Part B6, adr decision 9): mark a ticket whose money
 * was handed back by hand in the payment provider's portal as VOID, so the door refuses it.
 *
 * Voiding never moves money and never touches the order, the totals or `status`: it only sets
 * `voidedAt`, `voidedByUid`, `voidReason` and `doorUpdatedAt` on the ticket (the field the F4
 * manifest reads, lib/door-offline/manifest-entry.ts) and appends one record to `ticketVoids`.
 * One-way: nothing in this module clears `voidedAt`.
 */

const TICKETS_COLLECTION = 'tickets';
export const TICKET_VOIDS_COLLECTION = 'ticketVoids';
export const VOID_REASON_MAX_LENGTH = 200;
const BOOKING_REF_MAX_LENGTH = 40;

/** Statuses a void may be recorded against. `reserved` was never paid, so there is nothing to void. */
const VOIDABLE_STATUSES: ReadonlySet<string> = new Set(['paid', 'checked-in', 'refunded', 'cancelled']);

export interface VoidRequest {
  bookingRef: string;
  reason: string | null;
}

export type ParsedVoidRequest = { ok: true; request: VoidRequest } | { ok: false };

/** Boundary validation of the JSON body: reject, never repair. */
export function parseVoidRequest(body: Record<string, unknown>): ParsedVoidRequest {
  const { bookingRef, reason } = body;
  if (typeof bookingRef !== 'string') return { ok: false };
  const trimmedRef = bookingRef.trim();
  if (trimmedRef.length === 0 || trimmedRef.length > BOOKING_REF_MAX_LENGTH) return { ok: false };
  let cleanReason: string | null = null;
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== 'string') return { ok: false };
    const trimmedReason = reason.trim();
    if (trimmedReason.length > VOID_REASON_MAX_LENGTH) return { ok: false };
    cleanReason = trimmedReason.length > 0 ? trimmedReason : null;
  }
  return { ok: true, request: { bookingRef: normalizeManualBookingRef(trimmedRef), reason: cleanReason } };
}

export interface VoidActor {
  uid: string;
  email: string | null;
}

export interface TicketVoidUpdate {
  voidedAt: Timestamp;
  voidedByUid: string;
  voidReason: string | null;
  doorUpdatedAt: FieldValue;
}

export interface TicketVoidAuditRecord {
  ticketId: string;
  bookingRef: string;
  showId: string;
  orderId: string | null;
  voidedByUid: string;
  voidedByEmail: string | null;
  reason: string | null;
  voidedAt: Timestamp;
}

export type VoidDecision =
  | { kind: 'not-found' }
  | { kind: 'not-voidable' }
  | { kind: 'already-voided' }
  | { kind: 'apply'; update: TicketVoidUpdate; audit: TicketVoidAuditRecord };

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** A ticket carries a void once `voidedAt` is set to anything but null. */
export function isTicketVoided(data: DocumentData): boolean {
  return data['voidedAt'] !== undefined && data['voidedAt'] !== null;
}

/**
 * Pure decision over one ticket document. Another show's ticket answers `not-found`, exactly as
 * a reference that does not exist, so a caller cannot probe which references exist elsewhere.
 * Every optional is coalesced to null: no `undefined` own-property reaches Firestore.
 */
export function decideTicketVoid(input: {
  ticketId: string;
  data: DocumentData | null;
  request: VoidRequest;
  actor: VoidActor;
  now: Date;
  /** The request's environment; a ticket of the other environment answers `not-found`. */
  env?: DeployEnv;
}): VoidDecision {
  const { data, request, actor, env } = input;
  if (data === null || data['showId'] !== NATIONAL_SHOW_ID) return { kind: 'not-found' };
  if (env !== undefined && !paymentRecordVisibleIn(env, data['issuedInTestMode'])) {
    return { kind: 'not-found' };
  }
  if (isTicketVoided(data)) return { kind: 'already-voided' };
  if (!VOIDABLE_STATUSES.has(String(data['status']))) return { kind: 'not-voidable' };

  const at = Timestamp.fromDate(input.now);
  return {
    kind: 'apply',
    update: {
      voidedAt: at,
      voidedByUid: actor.uid,
      voidReason: request.reason,
      // Server clock, in the same write as the void: the F4 delta (`doorUpdatedAt > cursor`) is
      // how an offline phone learns of the void before its next full list.
      doorUpdatedAt: FieldValue.serverTimestamp(),
    },
    audit: {
      ticketId: input.ticketId,
      bookingRef: stringOrNull(data['bookingRef']) ?? request.bookingRef,
      showId: NATIONAL_SHOW_ID,
      orderId: stringOrNull(data['orderId']),
      voidedByUid: actor.uid,
      voidedByEmail: actor.email,
      reason: request.reason,
      voidedAt: at,
    },
  };
}

export type VoidResult =
  | { ok: true; alreadyVoided: boolean; bookingRef: string }
  | { ok: false; code: 'not-found' | 'not-voidable' };

/**
 * Reads the ticket by booking reference, decides and writes in one transaction, so two
 * managers voiding the same ticket write one audit record (the loser re-reads and sees
 * `already-voided`). Calls no payment provider and never touches the order document.
 */
export async function voidTicketByBookingRef(
  request: VoidRequest,
  actor: VoidActor,
  now: Date = new Date(),
  env?: DeployEnv
): Promise<VoidResult> {
  const db = getFirestore(initAdmin());
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(
      db.collection(TICKETS_COLLECTION).where('bookingRef', '==', request.bookingRef).limit(1)
    );
    const doc = snapshot.empty ? null : snapshot.docs[0];
    const decision = decideTicketVoid({
      ticketId: doc?.id ?? '',
      data: doc ? doc.data() : null,
      request,
      actor,
      now,
      env,
    });
    if (decision.kind === 'not-found' || decision.kind === 'not-voidable' || doc === null) {
      return { ok: false, code: decision.kind === 'not-voidable' ? 'not-voidable' : 'not-found' } as const;
    }
    if (decision.kind === 'already-voided') {
      return { ok: true, alreadyVoided: true, bookingRef: request.bookingRef } as const;
    }
    transaction.update(doc.ref, { ...decision.update });
    transaction.create(db.collection(TICKET_VOIDS_COLLECTION).doc(), { ...decision.audit });
    return { ok: true, alreadyVoided: false, bookingRef: request.bookingRef } as const;
  });
}
