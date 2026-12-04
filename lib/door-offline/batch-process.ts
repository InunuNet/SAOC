// Firestore side of POST /api/admin/door/offline-batch: one transaction per queued event
// (offline-door-checkin B3 to B9). Inside it the audit document `checkinAttempts/{eventId}` is read
// first (a repeat upload of a decided event writes nothing; an undecided record does not count), then the ticket by its door key, then the pure reconcile
// decides, then the ticket update and the audit create commit together. A concurrent online admit
// between read and write makes Firestore retry the body against committed state. Server only.
import {
  FieldValue,
  getFirestore,
  type DocumentData,
  type Firestore,
  type Transaction,
} from 'firebase-admin/firestore';

import { CHECKIN_ATTEMPTS_COLLECTION } from '../checkin-audit';
import type { CheckinContext } from '../checkin-context';
import type { DeployEnv } from '../checkin-testing/env';
import { DOOR_TEST_ATTEMPTS_COLLECTION, DOOR_TEST_TICKETS_COLLECTION } from '../checkin-testing/purge-select';
import { initAdmin } from '../firebase-admin';

import { auditSpendsEventId } from './decided-outcome';
import { buildAdmitFields, readEventIds, storedInstant } from './admit-write';
import { buildOfflineAttemptRecord, type AuditTicketFacts } from './offline-audit';
import {
  reconcileQueuedEvent,
  type QueuedEvent,
  type ReconcileResult,
  type ServerTicketState,
  type SyncConflict,
} from './reconcile';
import { reconcileTestEvent, type ServerTestTicketState } from './reconcile-test';

const TICKETS_COLLECTION = 'tickets';

export interface BatchContext {
  context: CheckinContext;
  showId: string;
  liveMode: boolean;
  env: DeployEnv;
  /** The resolved check-in testing switch for `env`. */
  testing: unknown;
  uploadServerNow: Date;
  uploaderUid: string;
}

export interface EventResult {
  eventId: string;
  recorded: boolean;
  conflict: SyncConflict | null;
}

function stampMap(value: unknown): Record<string, Date> {
  const days: Record<string, Date> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return days;
  for (const [day, stamp] of Object.entries(value)) {
    const at = storedInstant(stamp);
    if (at) days[day] = at;
  }
  return days;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function toServerTicket(data: DocumentData): ServerTicketState {
  return {
    showId: str(data['showId']),
    ticketType: str(data['ticketType']),
    status: str(data['status']),
    chosenDay: strOrNull(data['chosenDay']),
    checkIns: stampMap(data['checkIns']),
    checkedInAt: storedInstant(data['checkedInAt']),
    voided: storedInstant(data['voidedAt']) !== null,
    issuedInTestMode: data['issuedInTestMode'],
    checkinEventIds: readEventIds(data['checkinEventIds']),
  };
}

function toServerTestTicket(data: DocumentData): ServerTestTicketState {
  return {
    env: data['env'],
    ticketType: str(data['ticketType']),
    status: str(data['status']),
    chosenDay: strOrNull(data['chosenDay']),
    checkIns: stampMap(data['checkIns']),
    checkedInAt: storedInstant(data['checkedInAt']),
    checkinEventIds: readEventIds(data['checkinEventIds']),
  };
}

function auditFacts(data: DocumentData | null): AuditTicketFacts | null {
  if (data === null) return null;
  return { bookingRef: strOrNull(data['bookingRef']), showId: strOrNull(data['showId']), orderId: strOrNull(data['orderId']) };
}

async function findByDoorKey(
  db: Firestore,
  transaction: Transaction,
  collection: string,
  doorKey: string
): Promise<FirebaseFirestore.QueryDocumentSnapshot | null> {
  const snapshot = await transaction.get(db.collection(collection).where('doorKey', '==', doorKey).limit(1));
  return snapshot.empty ? null : snapshot.docs[0];
}

interface Decided {
  result: ReconcileResult;
  facts: AuditTicketFacts | null;
  ticketRef: FirebaseFirestore.DocumentReference | null;
  ticketData: DocumentData | null;
  isTest: boolean;
}

async function decide(
  db: Firestore,
  transaction: Transaction,
  event: QueuedEvent,
  ctx: BatchContext,
  alreadyRecorded: boolean
): Promise<Decided> {
  if (event.outcome !== 'admit' || alreadyRecorded) {
    // Refusals and repeats read no ticket: audit only (B8) or nothing at all (B4).
    const result = reconcileQueuedEvent({ ...baseInput(event, ctx), ticket: null, alreadyRecorded });
    return { result, facts: null, ticketRef: null, ticketData: null, isTest: false };
  }
  const real = await findByDoorKey(db, transaction, TICKETS_COLLECTION, event.k);
  if (real) {
    const ticketData = real.data();
    const result = reconcileQueuedEvent({ ...baseInput(event, ctx), ticket: toServerTicket(ticketData), alreadyRecorded });
    return { result, facts: auditFacts(ticketData), ticketRef: real.ref, ticketData, isTest: false };
  }
  const test = await findByDoorKey(db, transaction, DOOR_TEST_TICKETS_COLLECTION, event.k);
  if (test) {
    const ticketData = test.data();
    const result = reconcileTestEvent({
      event,
      ticket: toServerTestTicket(ticketData),
      alreadyRecorded,
      uploadServerNow: ctx.uploadServerNow,
      requestEnv: ctx.env,
      testing: ctx.testing,
      window: ctx.context.window,
      daySelectionTypes: ctx.context.daySelectionTypes,
    });
    return { result, facts: auditFacts(ticketData), ticketRef: test.ref, ticketData, isTest: true };
  }
  const result = reconcileQueuedEvent({ ...baseInput(event, ctx), ticket: null, alreadyRecorded });
  return { result, facts: null, ticketRef: null, ticketData: null, isTest: false };
}

function baseInput(event: QueuedEvent, ctx: BatchContext) {
  return {
    event,
    uploadServerNow: ctx.uploadServerNow,
    window: ctx.context.window,
    daySelectionTypes: ctx.context.daySelectionTypes,
    excludedDaysByType: ctx.context.excludedDaysByType,
    liveMode: ctx.liveMode,
    showId: ctx.showId,
  };
}

function writeOutcome(
  transaction: Transaction,
  db: Firestore,
  event: QueuedEvent,
  ctx: BatchContext,
  decided: Decided,
  supersedeUndecided: boolean
): void {
  const { result } = decided;
  if (result.apply && decided.ticketRef && decided.ticketData) {
    const fields = buildAdmitFields(decided.ticketData, result.apply.day, result.apply.at, event.eventId);
    transaction.update(decided.ticketRef, { ...fields, doorUpdatedAt: FieldValue.serverTimestamp() });
  }
  const record = buildOfflineAttemptRecord({
    event,
    ticket: decided.facts,
    conflict: result.conflict,
    clockSuspect: result.clockSuspect,
    effectiveScannedAt: result.effectiveScannedAt,
    uploadedByUid: ctx.uploaderUid,
    uploadServerNow: ctx.uploadServerNow,
  });
  const collection = decided.isTest ? DOOR_TEST_ATTEMPTS_COLLECTION : CHECKIN_ATTEMPTS_COLLECTION;
  const document = decided.isTest ? { ...record, env: ctx.env } : record;
  const target = db.collection(collection).doc(event.eventId);
  // An undecided record (an old infra-error written under this id) is replaced, not kept.
  if (supersedeUndecided) transaction.set(target, document);
  else transaction.create(target, document);
}

/** Reconciles one queued event in its own transaction. Never rejects an upload for a conflict. */
export async function processQueuedEvent(event: QueuedEvent, ctx: BatchContext, db: Firestore = getFirestore(initAdmin())): Promise<EventResult> {
  return db.runTransaction(async (transaction): Promise<EventResult> => {
    const realAudit = await transaction.get(db.collection(CHECKIN_ATTEMPTS_COLLECTION).doc(event.eventId));
    const testAudit = await transaction.get(db.collection(DOOR_TEST_ATTEMPTS_COLLECTION).doc(event.eventId));
    const spent = auditSpendsEventId(realAudit.exists, realAudit.data()) || auditSpendsEventId(testAudit.exists, testAudit.data());
    const decided = await decide(db, transaction, event, ctx, spent);
    if (decided.result.conflict === 'duplicate-upload') {
      return { eventId: event.eventId, recorded: false, conflict: 'duplicate-upload' };
    }
    writeOutcome(transaction, db, event, ctx, decided, realAudit.exists || testAudit.exists);
    return { eventId: event.eventId, recorded: true, conflict: decided.result.conflict };
  });
}
