// The one write shape of a door admission, shared by the online check-in, the offline upload and
// the door-test path so they cannot drift (door plan F5). Server only (Firestore Timestamps).
import { Timestamp, type DocumentData, type Firestore, type Transaction } from 'firebase-admin/firestore';

import { CHECKIN_ATTEMPTS_COLLECTION } from '../checkin-audit';
import { unmappedFirstDay } from '../checkin-day-policy';
import { isDecidedOutcome } from './offline-audit';

// Same name as DOOR_TEST_ATTEMPTS_COLLECTION (checkin-testing/purge-select.ts); not imported so this
// write-shape module keeps its few, pure dependencies.
const TEST_ATTEMPTS_COLLECTION = 'doorTestAttempts';

export interface AdmitFields {
  status: 'checked-in';
  checkedInAt: Timestamp;
  checkIns: Record<string, Timestamp>;
  /** Present only when the admission carries an event id; never an undefined own-property. */
  checkinEventIds?: Record<string, string>;
}

function usableMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The instant a stored Timestamp holds (duck-typed, as the door has always read it), or null. */
export function storedInstant(value: unknown): Date | null {
  if (value === null || typeof value !== 'object') return null;
  const toDate = (value as { toDate?: unknown }).toDate; // duck-typed Firestore Timestamp
  if (typeof toDate !== 'function') return null;
  const date: unknown = toDate.call(value);
  return date instanceof Date && Number.isFinite(date.getTime()) ? date : null;
}

/** The day-to-event-id map a ticket already carries, strings only. */
export function readEventIds(value: unknown): Record<string, string> {
  const ids: Record<string, string> = {};
  if (!usableMap(value)) return ids;
  for (const [day, id] of Object.entries(value)) {
    if (typeof id === 'string') ids[day] = id;
  }
  return ids;
}

/**
 * The fields an admission at `at` on `day` sets on a ticket document. The first admission time is
 * kept when present, and also recorded under its own day when the map lacks it; the admitted day
 * gets `at`.
 */
export function buildAdmitFields(data: DocumentData, day: string, at: Date, eventId: string | null): AdmitFields {
  const firstDate = storedInstant(data['checkedInAt']);
  const checkedInAt = firstDate ? (data['checkedInAt'] as Timestamp) : Timestamp.fromDate(at); // a Timestamp: storedInstant read it above
  const previous = data['checkIns'];
  const checkIns: Record<string, Timestamp> = usableMap(previous)
    ? { ...(previous as Record<string, Timestamp>) } // the map this door wrote: day to Timestamp
    : {};
  // Legacy backfill: checkedInAt is recorded under its SAST day only when the map does not already
  // hold that very instant (the policy's own predicate), never over an existing key. A map that
  // holds the instant is never re-derived from checkedInAt, whose real time can fall after the SAST
  // midnight of the day the admission counted for (ruling C2).
  const firstDay = firstDate ? unmappedFirstDay(firstDate, previous) : null;
  if (firstDay !== null && !Object.prototype.hasOwnProperty.call(checkIns, firstDay)) {
    checkIns[firstDay] = checkedInAt;
  }
  checkIns[day] = Timestamp.fromDate(at);
  const fields: AdmitFields = { status: 'checked-in', checkedInAt, checkIns };
  if (eventId !== null) fields.checkinEventIds = { ...readEventIds(data['checkinEventIds']), [day]: eventId };
  return fields;
}

// The event id is bound to the ONE ticket it admitted, inside the admission transaction. The online scan
// and the offline upload both call readEventBinding/writeEventBinding, so an event id can never admit
// two different tickets, whichever path sees it first and whether or not the audit write survived.
export const EVENT_BINDINGS_COLLECTION = 'doorEventBindings';

/**
 * The code for "this event id already admitted a different ticket". A clearly named constant until
 * the architect names the final outcome code.
 */
export const EVENT_ID_CONFLICT = 'event-id-conflict';

export interface EventBinding {
  /** Full Firestore path of the admitted ticket, so a real and a test ticket can never collide. */
  ticketPath: string;
  day: string;
  firstAdmission: boolean;
}

export type EventBindingState =
  | { kind: 'free' }
  | { kind: 'replay'; binding: EventBinding }
  | { kind: 'conflict' };

function parseBinding(value: unknown): EventBinding | null {
  if (value === null || typeof value !== 'object') return null;
  const { ticketPath, day, firstAdmission } = value as Record<string, unknown>; // stored by writeEventBinding
  if (typeof ticketPath !== 'string' || typeof day !== 'string' || typeof firstAdmission !== 'boolean') return null;
  return { ticketPath, day, firstAdmission };
}

/**
 * Reads the binding for `eventId` (one read inside the caller's transaction). The same ticket is an
 * idempotent replay; any other ticket, or a stored record that cannot be read, is a conflict
 * (fail closed).
 */
export async function readEventBinding(
  transaction: Transaction,
  db: Firestore,
  eventId: string,
  ticketPath: string
): Promise<EventBindingState> {
  const snapshot = await transaction.get(db.collection(EVENT_BINDINGS_COLLECTION).doc(eventId));
  if (!snapshot.exists) return { kind: 'free' };
  const binding = parseBinding(snapshot.data());
  if (binding === null || binding.ticketPath !== ticketPath) return { kind: 'conflict' };
  return { kind: 'replay', binding };
}

/**
 * The state an ADMISSION sees for `eventId`: the binding first (same ticket is a replay, another or
 * unreadable is a conflict), and when no binding exists the audit records under the id, real and
 * test. An id with any decided outcome is spent: it may never admit afterwards, because the answer
 * its first request gave (a refusal) cannot be undone by the same id. Reads only.
 */
export async function readEventStateForAdmission(
  transaction: Transaction,
  db: Firestore,
  eventId: string,
  ticketPath: string
): Promise<EventBindingState> {
  const state = await readEventBinding(transaction, db, eventId, ticketPath);
  if (state.kind !== 'free') return state;
  const real = await transaction.get(db.collection(CHECKIN_ATTEMPTS_COLLECTION).doc(eventId));
  const test = await transaction.get(db.collection(TEST_ATTEMPTS_COLLECTION).doc(eventId));
  const spent = (real.exists && isDecidedOutcome(real.data()?.['outcome'])) ||
    (test.exists && isDecidedOutcome(test.data()?.['outcome']));
  return spent ? { kind: 'conflict' } : state;
}

/** Creates the binding in the admitting transaction; a concurrent second create fails the commit. */
export function writeEventBinding(
  transaction: Transaction,
  db: Firestore,
  eventId: string,
  binding: EventBinding
): void {
  transaction.create(db.collection(EVENT_BINDINGS_COLLECTION).doc(eventId), { ...binding });
}
