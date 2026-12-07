// Pure builders and validators for the offline door upload: the id shapes a phone may send and the
// `checkinAttempts` record written for every queued event (offline-door-checkin spec B4). No
// Firestore, no network, no clock reads. Every builder returns every field, `null` when absent, so
// no `undefined` own-property can reach Firestore (docs/firestore-undefined-write-safety.md).
import {
  buildCheckinAttemptRecord,
  type CheckinAttemptOutcome,
  type CheckinAttemptRecord,
} from '../checkin-audit';

import type { QueuedEvent, SyncConflict } from './reconcile';

const EVENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** The canonical (lower-case) event id, or null when the value is not a UUID. */
export function parseEventId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  return EVENT_ID_PATTERN.test(lower) ? lower : null;
}

export function parseDeviceId(value: unknown): string | null {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value) ? value : null;
}

/**
 * The audit outcome of a queued event: what the phone decided. A phone refusal maps onto the
 * existing enum (not-on-device is the server's `not-found`); everything else keeps its name.
 */
export function outcomeForQueuedEvent(outcome: QueuedEvent['outcome']): CheckinAttemptOutcome {
  return outcome === 'not-on-device' ? 'not-found' : outcome;
}

/** What the server knows of the ticket, for the audit line only; null fields when unknown. */
export interface AuditTicketFacts {
  bookingRef: string | null;
  showId: string | null;
  orderId: string | null;
}

export interface OfflineAttemptRecord extends CheckinAttemptRecord {
  eventId: string;
  doorKey: string;
  conflict: SyncConflict | null;
  deviceScannedAt: Date;
  effectiveScannedAt: Date;
  clockSuspect: boolean;
  uploadedByUid: string;
  /** True when the phone's claimed scanner is not the account that uploaded the batch. */
  uidMismatch: boolean;
}

export interface OfflineAttemptInput {
  event: QueuedEvent;
  ticket: AuditTicketFacts | null;
  conflict: SyncConflict | null;
  clockSuspect: boolean;
  effectiveScannedAt: Date;
  uploadedByUid: string;
  uploadServerNow: Date;
}

export function buildOfflineAttemptRecord(input: OfflineAttemptInput): OfflineAttemptRecord {
  const { event } = input;
  // A code, never prose: the conflict for an admission, the phone's own refusal code otherwise.
  const reason = event.outcome === 'admit' ? input.conflict : event.outcome;
  const base = buildCheckinAttemptRecord({
    bookingRef: input.ticket?.bookingRef ?? null,
    showId: input.ticket?.showId ?? null,
    orderId: input.ticket?.orderId ?? null,
    outcome: outcomeForQueuedEvent(event.outcome),
    refusalReason: reason,
    scannedByUid: event.scannedByUid,
    deviceId: event.deviceId,
    now: input.effectiveScannedAt,
    source: 'offline-queued',
  });
  return {
    ...base,
    syncedAt: input.uploadServerNow,
    eventId: event.eventId,
    doorKey: event.k,
    conflict: input.conflict,
    deviceScannedAt: event.deviceScannedAt,
    effectiveScannedAt: input.effectiveScannedAt,
    clockSuspect: input.clockSuspect,
    uploadedByUid: input.uploadedByUid,
    uidMismatch: event.scannedByUid !== input.uploadedByUid,
  };
}

// An event id counts as processed only when a DECIDED outcome was recorded under it (see
// decided-outcome.ts). Lives here because the online check-in route already imports this module.
const UNDECIDED_OUTCOMES: ReadonlySet<string> = new Set(['infra-error', 'malformed', 'not-authorized']);

/** True when an attempt with this outcome settled the question for its event id. */
export function isDecidedOutcome(outcome: unknown): boolean {
  return typeof outcome === 'string' && !UNDECIDED_OUTCOMES.has(outcome);
}
