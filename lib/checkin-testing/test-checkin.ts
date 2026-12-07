/**
 * Server-only door admission for a TEST reference (offline-door-checkin spec T3, door plan F3).
 * It reads and writes `doorTestTickets` only; it never touches `tickets`, `orders` or
 * `checkinAttempts`, so a test admission can never reach a real ticket, a real check-in record or
 * a real total. The decision is the pure `decideTestTicketDoorAdmission`.
 */

import { Timestamp, getFirestore, type Firestore } from 'firebase-admin/firestore';

import { REFUSALS, type CheckinRefusalCode } from '@/lib/checkin';
import type { CheckinContext } from '@/lib/checkin-context';
import { getCheckinContext } from '@/lib/checkin-context';
import type { DeployEnv } from '@/lib/checkin-testing/env';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { DOOR_TEST_TICKETS_COLLECTION } from '@/lib/checkin-testing/purge-select';
import { decideTestTicketDoorAdmission } from '@/lib/checkin-testing/test-admission';
import { initAdmin } from '@/lib/firebase-admin';
import {
  EVENT_ID_CONFLICT,
  readEventBinding,
  readEventIds,
  readEventStateForAdmission,
  writeEventBinding,
} from '@/lib/door-offline/admit-write';

/** What the door screen may show of a test ticket: never the email address. */
export interface DoorTestTicketView {
  id: string;
  bookingRef: string;
  attendeeName: string;
  ticketType: string;
  status: 'checked-in';
  env: DeployEnv;
  /** The day this admission counted for; the phone stores it as its durable mark. */
  day: string;
}

export type TestCheckinResult =
  | { ok: true; test: true; firstAdmission: boolean; ticket: DoorTestTicketView }
  | { ok: false; code: CheckinRefusalCode; httpStatus: number; error: string };

export interface TestCheckinDeps {
  db?: Firestore;
  getContext?: (now: Date) => Promise<CheckinContext>;
  readTesting?: (env: DeployEnv, now: Date) => Promise<unknown>;
  /** The phone's event id for this scan; bound to the ticket it admits exactly like a real ticket. */
  eventId?: string | null;
}

function refuse(code: CheckinRefusalCode, error?: string): TestCheckinResult {
  const spec = REFUSALS[code];
  return { ok: false, code, httpStatus: spec.httpStatus, error: error ?? spec.error };
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toDate?: unknown }).toDate === 'function' // duck-typed Firestore Timestamp
  ) {
    return (value as { toDate: () => Date }).toDate(); // function presence checked on the line above
  }
  return null;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function admitted(
  id: string,
  bookingRef: string,
  data: FirebaseFirestore.DocumentData,
  env: DeployEnv,
  firstAdmission: boolean,
  day: string,
): TestCheckinResult {
  return {
    ok: true,
    test: true,
    firstAdmission,
    ticket: {
      id,
      bookingRef,
      attendeeName: asStringOrNull(data['attendeeName']) ?? '',
      ticketType: asStringOrNull(data['ticketType']) ?? '',
      status: 'checked-in',
      env,
      day,
    },
  };
}

/**
 * Admit a test ticket exactly once per testing day. The read, the decision and the write sit in
 * one transaction, so two phones scanning the same test ticket admit once.
 */
export async function checkInTestTicket(
  bookingRef: string,
  env: DeployEnv,
  now: Date,
  deps: TestCheckinDeps = {},
): Promise<TestCheckinResult> {
  const context = await (deps.getContext ?? getCheckinContext)(now);
  // A test ticket scan is rare, so it reads fresh: a stale cache must never turn a test QR away.
  const testing = await (
    deps.readTesting ?? ((e, n) => getCheckinTestingState(e, n, undefined, { fresh: true }))
  )(env, now);
  const db = deps.db ?? getFirestore(initAdmin());

  return db.runTransaction(async (transaction): Promise<TestCheckinResult> => {
    const snapshot = await transaction.get(
      db.collection(DOOR_TEST_TICKETS_COLLECTION).where('bookingRef', '==', bookingRef).limit(1),
    );
    // One event id admits one ticket, in the same collection and under the same rules as a real ticket.
    const eventId = deps.eventId ?? null;
    if (snapshot.empty) {
      // A bound id already admitted a ticket and may not be audited as a not-found (path '' never matches).
      if (eventId !== null && (await readEventBinding(transaction, db, eventId, '')).kind !== 'free') {
        return refuse(EVENT_ID_CONFLICT);
      }
      return refuse('not-found');
    }
    const doc = snapshot.docs[0];
    const data = doc.data();
    const ticketType = asStringOrNull(data['ticketType']) ?? '';

    const firstDate = toDate(data['checkedInAt']);
    const decideNow = (): ReturnType<typeof decideTestTicketDoorAdmission> =>
      decideTestTicketDoorAdmission({
        ticket: {
          env: data['env'],
          ticketType,
          status: data['status'],
          chosenDay: data['chosenDay'],
          checkIns: data['checkIns'],
          checkedInAt: firstDate,
        },
        now,
        requestEnv: env,
        testing,
        showWindow: context.window,
        requiresDaySelection: context.daySelectionTypes.includes(ticketType),
      });
    // The environment decision comes before the replay answer: a ticket issued in another
    // environment gets today's refusal (never ok), so a binding made elsewhere cannot replay here.
    if (data['env'] !== env) {
      const mismatch = decideNow();
      if (!mismatch.ok) return refuse(mismatch.code);
    }

    const binding = eventId === null ? null : await readEventStateForAdmission(transaction, db, eventId, doc.ref.path);
    if (binding?.kind === 'conflict') return refuse(EVENT_ID_CONFLICT);
    if (binding?.kind === 'replay') return admitted(doc.id, bookingRef, data, env, binding.binding.firstAdmission, binding.binding.day);
    const decision = decideNow();
    if (!decision.ok) return refuse(decision.code);

    if (eventId !== null) {
      writeEventBinding(transaction, db, eventId, {
        ticketPath: doc.ref.path, day: decision.day, firstAdmission: decision.firstAdmission,
      });
    }

    const previous = data['checkIns'];
    const checkIns: Record<string, Timestamp> =
      previous !== null && typeof previous === 'object' && !Array.isArray(previous)
        ? { ...(previous as Record<string, Timestamp>) } // map of day to Timestamp written by this module
        : {};
    const stamp = Timestamp.fromDate(now);
    checkIns[decision.day] = stamp;
    const checkedInAt = firstDate ? (data['checkedInAt'] as Timestamp) : stamp; // truthy Timestamp read above
    transaction.update(doc.ref, {
      status: 'checked-in',
      checkedInAt,
      checkIns,
      // Recorded exactly as the real-ticket writer does (buildAdmitFields): only with an event id.
      ...(eventId !== null
        ? { checkinEventIds: { ...readEventIds(data['checkinEventIds']), [decision.day]: eventId } }
        : {}),
      doorUpdatedAt: stamp,
    });

    return admitted(doc.id, bookingRef, data, env, decision.firstAdmission, decision.day);
  });
}
