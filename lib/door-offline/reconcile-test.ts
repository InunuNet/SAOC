// The pure decision for ONE queued offline scan of a door-test ticket (offline-door-checkin T3 and
// B4). A test ticket is judged against the testing period, never the real show, by the same pure
// rules the online test check-in uses. Same shape and clock clamp as reconcileQueuedEvent; no
// Firestore, no network, no clock reads.
import type { DeployEnv } from '../checkin-testing/env';
import { decideTestTicketDoorAdmission } from '../checkin-testing/test-admission';

import { clampScanTime, dayDecisionAt, type QueuedEvent, type ReconcileResult } from './reconcile';

export interface ServerTestTicketState {
  env: unknown;
  ticketType: string;
  status: string;
  chosenDay: string | null;
  checkIns: Record<string, Date>;
  checkedInAt: Date | null;
  checkinEventIds: Record<string, string>;
}

export interface ReconcileTestInput {
  event: QueuedEvent;
  ticket: ServerTestTicketState | null;
  alreadyRecorded: boolean;
  /** The route's constant-time check of `event.scanProof` against the found ticket's reference. */
  scanProofValid: boolean;
  uploadServerNow: Date;
  requestEnv: DeployEnv;
  /** The resolved check-in testing switch, as `getCheckinTestingState` returns it. */
  testing: unknown;
  window: { startDate: Date; endDate: Date } | null;
  daySelectionTypes: string[];
}

export function reconcileTestEvent(input: ReconcileTestInput): ReconcileResult {
  const { event, ticket } = input;
  const { effectiveScannedAt, clockSuspect, timeVerified } = clampScanTime({
    deviceScannedAt: event.deviceScannedAt,
    clockOffsetMs: event.clockOffsetMs,
    manifestServerNow: event.manifestServerNow,
    uploadServerNow: input.uploadServerNow,
  });
  const base = { clockSuspect, effectiveScannedAt };
  if (input.alreadyRecorded) return { apply: null, conflict: 'duplicate-upload', ...base };
  if (event.outcome !== 'admit') return { apply: null, conflict: null, ...base };
  if (!timeVerified) return { apply: null, conflict: 'unverified-time-at-sync', ...base };
  if (ticket === null) return { apply: null, conflict: 'unknown-at-sync', ...base };
  if (!input.scanProofValid) return { apply: null, conflict: 'no-scan-proof-at-sync', ...base };
  if (Object.values(ticket.checkinEventIds).includes(event.eventId)) {
    return { apply: null, conflict: 'already-applied', ...base };
  }
  const decision = decideTestTicketDoorAdmission({
    ticket: {
      env: ticket.env,
      ticketType: ticket.ticketType,
      status: ticket.status,
      chosenDay: ticket.chosenDay,
      checkIns: ticket.checkIns,
      checkedInAt: ticket.checkedInAt,
    },
    now: dayDecisionAt(event.manifestServerNow, effectiveScannedAt),
    requestEnv: input.requestEnv,
    testing: input.testing,
    showWindow: input.window,
    requiresDaySelection: input.daySelectionTypes.includes(ticket.ticketType),
  });
  if (decision.ok) {
    return { apply: { day: decision.day, at: effectiveScannedAt, firstAdmission: decision.firstAdmission }, conflict: null, ...base };
  }
  if (decision.code === 'test_ticket') return { apply: null, conflict: 'test-at-sync', ...base };
  if (decision.code === 'already-checked-in') return { apply: null, conflict: 'duplicate-admit', ...base };
  return { apply: null, conflict: `${decision.code}-at-sync`, ...base };
}
