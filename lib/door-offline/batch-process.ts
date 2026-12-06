// Firestore side of POST /api/admin/door/offline-batch: one transaction per queued event
// (offline-door-checkin B3 to B9). Inside it the audit document `checkinAttempts/{eventId}` is read
// first (a repeat upload of a decided event writes nothing; an undecided record does not count), then the ticket by its door key, then the pure reconcile
// decides, then the ticket update and the audit create commit together. A concurrent online admit
// between read and write makes Firestore retry the body against committed state. Server only.
import { timingSafeEqual } from 'node:crypto';

import {
  FieldValue,
  getFirestore,
  type DocumentData,
  type Firestore,
  type Transaction,
} from 'firebase-admin/firestore';

import { CHECKIN_ATTEMPTS_COLLECTION } from '../checkin-audit';
import { decideTestTicketAdmission } from '../checkin-test-ticket-guard';
import type { CheckinContext } from '../checkin-context';
import type { DeployEnv } from '../checkin-testing/env';
import { paymentRecordVisibleIn, type DeployEnv as TicketEnv } from '../deploy-env';
import { DOOR_TEST_ATTEMPTS_COLLECTION, DOOR_TEST_TICKETS_COLLECTION } from '../checkin-testing/purge-select';
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import { initAdmin } from '../firebase-admin';

import { auditSpendsEventId } from './decided-outcome';
import {
  buildAdmitFields,
  readEventBinding,
  type EventBindingState,
  readEventIds,
  storedInstant,
  writeEventBinding,
} from './admit-write';
import { deriveDoorKeys, doorScanProof } from './door-key';
import { verifyDoorListStamp } from './list-stamp';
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
const DOOR_CONFIG_COLLECTION = 'doorConfig';
const DOOR_STAMP_KEYS_COLLECTION = 'doorStampKeys';
const DEFAULT_KEY_ITERATIONS = 10000;

/**
 * What the route needs to check an upload against: the key that signs list stamps and the salt and
 * iterations the door keys were derived with. Either may be missing before the first manifest call;
 * every event is then unverified, never trusted. None of it is ever written to an audit record.
 */
export interface DoorVerifiers {
  stampKey: string | null;
  salt: string | null;
  iterations: number;
}

export interface BatchContext {
  context: CheckinContext;
  showId: string;
  liveMode: boolean;
  env: DeployEnv;
  /**
   * The environment real tickets are seen from (the strict host resolver). Only 'live' sees live
   * tickets unfiltered; any other value (beta, local, and unknown if it ever got here) sees a ticket
   * only when its environment stamp says it belongs there. An unknown request never reaches this
   * code: the route refuses it first (doorRefusesEnvironment, 503, nothing read or written).
   */
  ticketEnv: TicketEnv;
  /** The resolved check-in testing switch for `env`. */
  testing: unknown;
  uploadServerNow: Date;
  uploaderUid: string;
  verifiers: DoorVerifiers;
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

/** Reads the verification inputs once per request. A failed read throws, so the phone retries. */
export async function loadDoorVerifiers(showId: string, db: Firestore = getFirestore(initAdmin())): Promise<DoorVerifiers> {
  const [config, stamp] = await Promise.all([
    db.collection(DOOR_CONFIG_COLLECTION).doc(showId).get(),
    db.collection(DOOR_STAMP_KEYS_COLLECTION).doc(showId).get(),
  ]);
  const configData = config.exists ? config.data() : undefined;
  const stampData = stamp.exists ? stamp.data() : undefined;
  const iterations = configData?.['iterations'];
  return {
    stampKey: strOrNull(stampData?.['key']),
    salt: strOrNull(configData?.['salt']),
    iterations: typeof iterations === 'number' && Number.isInteger(iterations) && iterations > 0 ? iterations : DEFAULT_KEY_ITERATIONS,
  };
}

/** The event with the server time its list stamp vouches for; null when the stamp is not genuine. */
function withVerifiedTime(event: QueuedEvent, ctx: BatchContext): QueuedEvent {
  const { stampKey } = ctx.verifiers;
  const manifestServerNow = stampKey === null ? null : verifyDoorListStamp(stampKey, ctx.showId, event.listStamp);
  return { ...event, manifestServerNow };
}

/**
 * True only when the phone's proof matches the one derived from the FOUND ticket's own booking
 * reference, so a key alone (the list gives every phone every key) cannot admit anyone. The
 * comparison is constant-time and neither the scan key nor the proof is ever logged or stored.
 */
async function scanProofMatches(event: QueuedEvent, ticketData: DocumentData, verifiers: DoorVerifiers): Promise<boolean> {
  const reference = strOrNull(ticketData['bookingRef']);
  if (event.scanProof === null || reference === null || verifiers.salt === null) return false;
  const { scanKey } = await deriveDoorKeys(normalizeManualBookingRef(reference), verifiers.salt, verifiers.iterations);
  const expected = Buffer.from(await doorScanProof(scanKey, event.eventId, event.k), 'hex');
  const given = Buffer.from(event.scanProof, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * The real ticket for a door key as seen from `env`. For any environment other than live (beta,
 * local, and unknown if it ever got here) a live ticket answers not-found, before any other
 * reason, exactly like a key nothing matches; live keeps its rules.
 */
async function findRealTicket(
  db: Firestore,
  transaction: Transaction,
  doorKey: string,
  env: TicketEnv
): Promise<FirebaseFirestore.QueryDocumentSnapshot | null> {
  const found = await findByDoorKey(db, transaction, TICKETS_COLLECTION, doorKey);
  if (found === null || env === 'live') return found;
  return paymentRecordVisibleIn(env, found.data()['issuedInTestMode']) ? found : null;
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
    const result = reconcileQueuedEvent({ ...baseInput(event, ctx), ticket: null, alreadyRecorded, scanProofValid: false });
    return { result, facts: null, ticketRef: null, ticketData: null, isTest: false };
  }
  const real = await findRealTicket(db, transaction, event.k, ctx.ticketEnv);
  if (real) {
    const ticketData = real.data();
    const scanProofValid = await proofIfTimeVerified(event, ticketData, ctx);
    const result = reconcileQueuedEvent({ ...baseInput(event, ctx), ticket: toServerTicket(ticketData), alreadyRecorded, scanProofValid });
    return { result, facts: auditFacts(ticketData), ticketRef: real.ref, ticketData, isTest: false };
  }
  const test = await findByDoorKey(db, transaction, DOOR_TEST_TICKETS_COLLECTION, event.k);
  if (test) {
    const ticketData = test.data();
    const result = reconcileTestEvent({
      event,
      scanProofValid: await proofIfTimeVerified(event, ticketData, ctx),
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
  const result = reconcileQueuedEvent({ ...baseInput(event, ctx), ticket: null, alreadyRecorded, scanProofValid: false });
  return { result, facts: null, ticketRef: null, ticketData: null, isTest: false };
}

/** The proof costs one PBKDF2, so it is only derived once the time is verified (else it is moot). */
async function proofIfTimeVerified(event: QueuedEvent, ticketData: DocumentData, ctx: BatchContext): Promise<boolean> {
  if (event.manifestServerNow === null) return false;
  return scanProofMatches(event, ticketData, ctx.verifiers);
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
    writeEventBinding(transaction, db, event.eventId, {
      ticketPath: decided.ticketRef.path, day: result.apply.day, firstAdmission: result.apply.firstAdmission,
    });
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

/**
 * The door's outright, environment-dependent refusals, the same ones the online door applies before any
 * replay answer. A real ticket: another show, a test stamp this door refuses (decideTestTicketAdmission
 * with ctx.liveMode), or a ticket the door's environment does not see (paymentRecordVisibleIn with
 * ctx.ticketEnv). A door-test ticket: issued in another environment (decideTestTicketDoorAdmission:
 * other-env). Void and day rules are deliberately not here.
 */
function doorRefusesTicketOutright(
  ticketRef: FirebaseFirestore.DocumentReference,
  ticketData: DocumentData,
  ctx: BatchContext
): boolean {
  if (!ticketRef.path.startsWith(`${TICKETS_COLLECTION}/`)) return ticketData['env'] !== ctx.env;
  const wrongShow = strOrNull(ticketData['showId']) !== ctx.showId;
  const refused = decideTestTicketAdmission({
    issuedInTestMode: ticketData['issuedInTestMode'],
    liveMode: ctx.liveMode,
  }) === 'reject_test_ticket';
  // Split F5: a ticket this door's environment does not see (a live ticket on a beta or local door,
  // any ticket on an unknown one) is outside the door whatever the test stamp rule says.
  const unseen = !paymentRecordVisibleIn(ctx.ticketEnv, ticketData['issuedInTestMode']);
  return wrongShow || refused || unseen;
}

/**
 * The ONE place the offline path recognises a same-ticket binding as a replay. The door's outright
 * refusals come first, in the order the online door applies them: another show, then a test stamp on
 * a live door. A binding for this ticket that the door refuses is a conflict (duplicate-upload,
 * nothing applied, no audit), so a replay never crosses environments. Other refusals (void, day)
 * do not gate it: a legitimate same-environment replay answers already-applied as before.
 */
async function replayStateForDoor(
  transaction: Transaction,
  db: Firestore,
  eventId: string,
  ticketRef: FirebaseFirestore.DocumentReference,
  ticketData: DocumentData,
  ctx: BatchContext
): Promise<EventBindingState> {
  const state = await readEventBinding(transaction, db, eventId, ticketRef.path);
  if (state.kind !== 'replay') return state;
  return doorRefusesTicketOutright(ticketRef, ticketData, ctx) ? { kind: 'conflict' } : state;
}

/**
 * Binds the event id to the ticket it was decided against (admit-write.ts), the same record the
 * online scan writes. An id that admitted another ticket is a duplicate-upload, nothing applied
 * or written; an id this ticket already
 * holds is a replay. Reads only here: the binding itself is created in writeOutcome.
 */
async function bindEvent(
  db: Firestore,
  transaction: Transaction,
  event: QueuedEvent,
  decided: Decided,
  ctx: BatchContext
): Promise<Decided> {
  if (decided.result.conflict === 'duplicate-upload') return decided;
  if (!decided.ticketRef || !decided.ticketData) {
    // No ticket was resolved (a refusal, or a key nothing matches), so nothing here would be applied;
    // but a binding means this id already admitted a ticket and is spent for every kind of event.
    // No ticket path equals '', so any binding reads as a conflict. One extra read.
    const bound = await readEventBinding(transaction, db, event.eventId, '');
    return bound.kind === 'free' ? decided : { ...decided, result: { ...decided.result, apply: null, conflict: 'duplicate-upload' } };
  }
  const state = await replayStateForDoor(transaction, db, event.eventId, decided.ticketRef, decided.ticketData, ctx);
  if (state.kind === 'free') {
    // The pure reconciles recognise a replay from checkinEventIds before the environment decision; whatever
    // recognised it, no already-applied leaves for a ticket this door refuses outright.
    if (decided.result.conflict !== 'already-applied' || !doorRefusesTicketOutright(decided.ticketRef, decided.ticketData, ctx)) {
      return decided;
    }
    return { ...decided, result: { ...decided.result, apply: null, conflict: 'duplicate-upload' } };
  }
  const conflict = state.kind === 'conflict' ? 'duplicate-upload' : 'already-applied';
  return { ...decided, result: { ...decided.result, apply: null, conflict } };
}

/**
 * A repeat of an admit whose event id is bound to the very ticket (real or door-test) its key finds: an idempotent replay
 * that answers already-applied and writes nothing, so the first audit is never rewritten. Any other
 * repeat (a refusal, another ticket, no binding, an unreadable one, a ticket this door refuses) stays a
 * duplicate-upload.
 */
async function isSameTicketReplay(
  db: Firestore,
  transaction: Transaction,
  event: QueuedEvent,
  ctx: BatchContext
): Promise<boolean> {
  // A door-test ticket replays exactly like a real one (same binding, same environment rule).
  const found =
    (await findRealTicket(db, transaction, event.k, ctx.ticketEnv)) ??
    (await findByDoorKey(db, transaction, DOOR_TEST_TICKETS_COLLECTION, event.k));
  if (found === null) return false;
  return (await replayStateForDoor(transaction, db, event.eventId, found.ref, found.data(), ctx)).kind === 'replay';
}

/** Reconciles one queued event in its own transaction. Never rejects an upload for a conflict. */
export async function processQueuedEvent(rawEvent: QueuedEvent, ctx: BatchContext, db: Firestore = getFirestore(initAdmin())): Promise<EventResult> {
  const event = withVerifiedTime(rawEvent, ctx);
  return db.runTransaction(async (transaction): Promise<EventResult> => {
    const realAudit = await transaction.get(db.collection(CHECKIN_ATTEMPTS_COLLECTION).doc(event.eventId));
    const testAudit = await transaction.get(db.collection(DOOR_TEST_ATTEMPTS_COLLECTION).doc(event.eventId));
    const spent = auditSpendsEventId(realAudit.exists, realAudit.data()) || auditSpendsEventId(testAudit.exists, testAudit.data());
    if (spent && event.outcome === 'admit' && (await isSameTicketReplay(db, transaction, event, ctx))) {
      return { eventId: event.eventId, recorded: false, conflict: 'already-applied' };
    }
    const decided = await bindEvent(db, transaction, event, await decide(db, transaction, event, ctx, spent), ctx);
    if (decided.result.conflict === 'duplicate-upload') {
      return { eventId: event.eventId, recorded: false, conflict: 'duplicate-upload' };
    }
    writeOutcome(transaction, db, event, ctx, decided, realAudit.exists || testAudit.exists);
    return { eventId: event.eventId, recorded: true, conflict: decided.result.conflict };
  });
}
