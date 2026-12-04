// The pure decision the upload route makes for ONE queued offline scan, inside the same Firestore
// transaction that reads the ticket (offline-door-checkin spec B4). It never rejects an upload:
// the person is already inside, so the answer is "apply" or "record this conflict". No Firestore,
// no network and no clock reads; time is always passed in. It never mutates its input.
import { decideDayAdmission } from '../checkin-day-policy';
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
  /** Server time of the list the phone decided against. */
  manifestServerNow: Date;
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
  uploadServerNow: Date;
  window: { startDate: Date; endDate: Date } | null;
  daySelectionTypes: string[];
  excludedDaysByType: Record<string, string[]>;
  liveMode: boolean;
  showId: string;
}

export type SyncConflict =
  | 'duplicate-upload'
  | 'unknown-at-sync'
  | 'wrong-show-at-sync'
  | 'already-applied'
  | 'void-at-sync'
  | 'test-at-sync'
  | 'duplicate-admit'
  | 'not_show_day-at-sync'
  | 'wrong_day-at-sync'
  | 'unpaid-at-sync';

export interface ReconcileResult {
  apply: { day: string; at: Date; firstAdmission: boolean } | null;
  conflict: SyncConflict | null;
  clockSuspect: boolean;
  effectiveScannedAt: Date;
}

/** A clamp that moved the corrected scan time by more than this marks the event suspect. */
export const CLOCK_SUSPECT_MS = 5 * 60 * 1000;

export interface ScanTimeInput {
  deviceScannedAt: Date;
  clockOffsetMs: number;
  manifestServerNow: Date;
  uploadServerNow: Date;
}

/**
 * Phone time plus the phone's measured server offset, clamped into [time of the list the phone
 * used, upload time]. Both bounds are server clocks, so a phone can never claim an earlier or a
 * later admission than the server could have seen.
 */
export function clampScanTime(input: ScanTimeInput): { effectiveScannedAt: Date; clockSuspect: boolean } {
  const corrected = input.deviceScannedAt.getTime() + input.clockOffsetMs;
  const lower = input.manifestServerNow.getTime();
  const upper = input.uploadServerNow.getTime();
  const clamped = Math.min(Math.max(corrected, lower), upper);
  return {
    effectiveScannedAt: new Date(clamped),
    clockSuspect: Math.abs(corrected - clamped) > CLOCK_SUSPECT_MS,
  };
}

function isVoided(ticket: ServerTicketState): boolean {
  return ticket.voided || ticket.status === 'refunded' || ticket.status === 'cancelled';
}

function alreadyCarriesEvent(ticket: ServerTicketState, eventId: string): boolean {
  return Object.values(ticket.checkinEventIds).includes(eventId);
}

function decideTicket(input: ReconcileInput, ticket: ServerTicketState, at: Date): Pick<ReconcileResult, 'apply' | 'conflict'> {
  const { event } = input;
  if (ticket.showId !== input.showId) return { apply: null, conflict: 'wrong-show-at-sync' };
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
    now: at,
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
  const { effectiveScannedAt, clockSuspect } = clampScanTime({
    deviceScannedAt: event.deviceScannedAt,
    clockOffsetMs: event.clockOffsetMs,
    manifestServerNow: event.manifestServerNow,
    uploadServerNow: input.uploadServerNow,
  });
  const base = { clockSuspect, effectiveScannedAt };
  if (input.alreadyRecorded) return { apply: null, conflict: 'duplicate-upload', ...base };
  // A refusal made offline is audited only: nobody was admitted, so there is nothing to reconcile.
  if (event.outcome !== 'admit') return { apply: null, conflict: null, ...base };
  if (input.ticket === null) return { apply: null, conflict: 'unknown-at-sync', ...base };
  return { ...decideTicket(input, input.ticket, effectiveScannedAt), ...base };
}
