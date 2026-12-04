// The pure decision the upload route makes for ONE queued offline scan, inside the same Firestore
// transaction that reads the ticket (offline-door-checkin spec B4). It never rejects an upload:
// the person is already inside, so the answer is "apply" or "record this conflict". No Firestore,
// no network and no clock reads; time is always passed in. It never mutates its input.
import { decideDayAdmission, sastDay } from '../checkin-day-policy';
import { decideTestTicketAdmission } from '../checkin-test-ticket-guard';

export type OfflineRefusalCode =
  | 'offline-expired'
  | 'not-on-device'
  | 'void'
  | 'test_ticket'
  | 'not_show_day'
  | 'wrong_day'
  | 'already-checked-in'
  | 'unpaid';

export interface QueuedEvent {
  eventId: string;
  deviceId: string;
  k: string;
  outcome: 'admit' | OfflineRefusalCode;
  /** The day the phone decided; informational only, the server decides the day itself. */
  day: string | null;
  deviceScannedAt: Date;
  clockOffsetMs: number;
  scannedByUid: string;
  /** The signed stamp of the list the phone decided against, exactly as the manifest gave it. */
  listStamp: string | null;
  /** Proof that the booking reference itself was scanned (door-key.ts doorScanProof). */
  scanProof: string | null;
  /**
   * Server time the route verified from `listStamp`, or null when the stamp is missing, forged or
   * for another show. Never the phone's own claim.
   */
  manifestServerNow: Date | null;
}

export interface ServerTicketState {
  showId: string;
  ticketType: string;
  status: string;
  chosenDay: string | null;
  checkIns: Record<string, Date>;
  checkedInAt: Date | null;
  voided: boolean;
  issuedInTestMode: unknown;
  checkinEventIds: Record<string, string>;
}

export interface ReconcileInput {
  event: QueuedEvent;
  ticket: ServerTicketState | null;
  alreadyRecorded: boolean;
  /** The route's constant-time check of `event.scanProof` against the found ticket's reference. */
  scanProofValid: boolean;
  uploadServerNow: Date;
  window: { startDate: Date; endDate: Date } | null;
  daySelectionTypes: string[];
  excludedDaysByType: Record<string, string[]>;
  liveMode: boolean;
  showId: string;
}

export type SyncConflict =
  | 'duplicate-upload'
  | 'unverified-time-at-sync'
  | 'unknown-at-sync'
  | 'no-scan-proof-at-sync'
  | 'wrong-show-at-sync'
  | 'already-applied'
  | 'void-at-sync'
  | 'test-at-sync'
  | 'duplicate-admit'
  | 'not_show_day-at-sync'
  | 'wrong_day-at-sync'
  | 'unpaid-at-sync'
  /** Set by the batch transaction, not by this pure decision: the event id admitted another ticket. */
  | 'event-id-conflict';

export interface ReconcileResult {
  apply: { day: string; at: Date; firstAdmission: boolean } | null;
  conflict: SyncConflict | null;
  clockSuspect: boolean;
  effectiveScannedAt: Date;
}

/** A clamp that moved the corrected scan time by more than this marks the event suspect. */
export const CLOCK_SUSPECT_MS = 5 * 60 * 1000;
/** A list stamp older than this, measured against the upload, is stale. */
export const STAMP_MAX_AGE_MS = 48 * 60 * 60 * 1000;
/** A list's door grant never outlives this, so no scan can sit later than stamp plus this. */
export const STAMP_GRANT_MS = 12 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Ruling C2 (a): the last ms a list's grant can cover, one ms before the first 02:00 SAST strictly
 * after the stamp (02:00 SAST is 00:00 UTC, so the next UTC midnight after the stamp).
 */
function grantCutoffMs(stampMs: number): number {
  return (Math.floor(stampMs / DAY_MS) + 1) * DAY_MS - 1;
}

/**
 * Ruling C2 (b): the instant the day rule runs at, min(effective scan time, last ms of the SAST
 * calendar day of the list stamp). Nothing a phone claims moves an admission off its list's day.
 * Never changes the stored scan time or clockSuspect.
 */
export function dayDecisionAt(manifestServerNow: Date | null, effectiveScannedAt: Date): Date {
  if (manifestServerNow === null) return effectiveScannedAt;
  const lastMs = new Date(`${sastDay(manifestServerNow)}T21:59:59.999Z`);
  return lastMs.getTime() < effectiveScannedAt.getTime() ? lastMs : effectiveScannedAt;
}

export interface ScanTimeInput {
  deviceScannedAt: Date;
  clockOffsetMs: number;
  manifestServerNow: Date | null;
  uploadServerNow: Date;
}

export interface ScanTime {
  effectiveScannedAt: Date;
  clockSuspect: boolean;
  /** False when the list stamp cannot vouch for the time; the event is then never applied. */
  timeVerified: boolean;
}

/**
 * Phone time plus the phone's measured server offset, clamped into [verified list time,
 * min(upload, list time + 12 h)]. Every bound is a server clock. A stamp that is missing, newer
 * than the upload or older than 48 h before it vouches for nothing: effective time is then the
 * upload time and the event is suspect.
 */
export function clampScanTime(input: ScanTimeInput): ScanTime {
  const upload = input.uploadServerNow.getTime();
  const stamp = input.manifestServerNow === null ? null : input.manifestServerNow.getTime();
  if (stamp === null || stamp > upload || stamp < upload - STAMP_MAX_AGE_MS) {
    return { effectiveScannedAt: new Date(upload), clockSuspect: true, timeVerified: false };
  }
  const corrected = input.deviceScannedAt.getTime() + input.clockOffsetMs;
  const upper = Math.min(upload, stamp + STAMP_GRANT_MS, grantCutoffMs(stamp));
  const clamped = Math.min(Math.max(corrected, stamp), upper);
  return {
    effectiveScannedAt: new Date(clamped),
    clockSuspect: Math.abs(corrected - clamped) > CLOCK_SUSPECT_MS,
    timeVerified: true,
  };
}

function isVoided(ticket: ServerTicketState): boolean {
  return ticket.voided || ticket.status === 'refunded' || ticket.status === 'cancelled';
}

function alreadyCarriesEvent(ticket: ServerTicketState, eventId: string): boolean {
  return Object.values(ticket.checkinEventIds).includes(eventId);
}

function decideTicket(input: ReconcileInput, ticket: ServerTicketState, at: Date): Pick<ReconcileResult, 'apply' | 'conflict'> {
  const decisionAt = dayDecisionAt(input.event.manifestServerNow, at);
  const { event } = input;
  if (ticket.showId !== input.showId) return { apply: null, conflict: 'wrong-show-at-sync' };
  if (!input.scanProofValid) return { apply: null, conflict: 'no-scan-proof-at-sync' };
  if (alreadyCarriesEvent(ticket, event.eventId)) return { apply: null, conflict: 'already-applied' };
  if (isVoided(ticket)) return { apply: null, conflict: 'void-at-sync' };
  if (decideTestTicketAdmission({ issuedInTestMode: ticket.issuedInTestMode, liveMode: input.liveMode }) === 'reject_test_ticket') {
    return { apply: null, conflict: 'test-at-sync' };
  }
  const decision = decideDayAdmission({
    ticket: {
      ticketType: ticket.ticketType,
      status: ticket.status,
      chosenDay: ticket.chosenDay,
      checkIns: ticket.checkIns,
      checkedInAt: ticket.checkedInAt,
    },
    now: decisionAt,
    window: input.window,
    requiresDaySelection: input.daySelectionTypes.includes(ticket.ticketType),
    excludedDays: Object.hasOwn(input.excludedDaysByType, ticket.ticketType)
      ? input.excludedDaysByType[ticket.ticketType]
      : null,
  });
  if (decision.ok) return { apply: { day: decision.day, at, firstAdmission: decision.firstAdmission }, conflict: null };
  if (decision.code === 'already-checked-in') return { apply: null, conflict: 'duplicate-admit' };
  return { apply: null, conflict: `${decision.code}-at-sync` };
}

export function reconcileQueuedEvent(input: ReconcileInput): ReconcileResult {
  const { event } = input;
  const { effectiveScannedAt, clockSuspect, timeVerified } = clampScanTime({
    deviceScannedAt: event.deviceScannedAt,
    clockOffsetMs: event.clockOffsetMs,
    manifestServerNow: event.manifestServerNow,
    uploadServerNow: input.uploadServerNow,
  });
  const base = { clockSuspect, effectiveScannedAt };
  if (input.alreadyRecorded) return { apply: null, conflict: 'duplicate-upload', ...base };
  // A refusal made offline is audited only: nobody was admitted, so there is nothing to reconcile.
  if (event.outcome !== 'admit') return { apply: null, conflict: null, ...base };
  if (!timeVerified) return { apply: null, conflict: 'unverified-time-at-sync', ...base };
  if (input.ticket === null) return { apply: null, conflict: 'unknown-at-sync', ...base };
  return { ...decideTicket(input, input.ticket, effectiveScannedAt), ...base };
}
