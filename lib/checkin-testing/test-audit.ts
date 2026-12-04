/**
 * Audit trail for door-test scans: the checkinAttempts record shape plus `env`, written only to
 * `doorTestAttempts` (offline-door-checkin spec T3). Never throws: a failed audit write is logged
 * and must not change the scan's answer, exactly like the real audit.
 */

import { getFirestore, type Firestore } from 'firebase-admin/firestore';

import {
  buildCheckinAttemptRecord,
  type CheckinAttemptOutcome,
  type CheckinAttemptRecord,
} from '@/lib/checkin-audit';
import type { DeployEnv } from '@/lib/checkin-testing/env';
import { DOOR_TEST_ATTEMPTS_COLLECTION } from '@/lib/checkin-testing/purge-select';
import { initAdmin } from '@/lib/firebase-admin';
import { isDecidedOutcome } from '@/lib/door-offline/offline-audit';

export type DoorTestAttemptRecord = CheckinAttemptRecord & { env: DeployEnv };

export interface DoorTestAttemptInput {
  env: DeployEnv;
  bookingRef: string;
  outcome: CheckinAttemptOutcome;
  refusalReason: string | null;
  scannedByUid: string | null;
  now: Date;
  /** The phone's event id, when the scan carried one. */
  eventId?: string | null;
}

/** gRPC status code Firestore reports for create() on an existing document. */
const ALREADY_EXISTS_CODE = 6;

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === ALREADY_EXISTS_CODE; // Firestore errors carry a numeric gRPC code
}

export function buildDoorTestAttemptRecord(input: DoorTestAttemptInput): DoorTestAttemptRecord {
  return {
    ...buildCheckinAttemptRecord({
      bookingRef: input.bookingRef,
      showId: null,
      orderId: null,
      outcome: input.outcome,
      refusalReason: input.refusalReason,
      scannedByUid: input.scannedByUid,
      now: input.now,
    }),
    env: input.env,
  };
}

export async function recordDoorTestAttempt(
  input: DoorTestAttemptInput,
  db: Firestore = getFirestore(initAdmin()),
): Promise<void> {
  try {
    const record = buildDoorTestAttemptRecord(input);
    const collection = db.collection(DOOR_TEST_ATTEMPTS_COLLECTION);
    // A DECIDED scan that carries an event id is audited under it, so the id is spent for every
    // later request and the phone's upload finds it (same rule as a real scan, route.ts audit()).
    if (input.eventId != null && isDecidedOutcome(input.outcome)) {
      await collection.doc(input.eventId).create({ ...record, eventId: input.eventId });
    } else {
      await collection.add(record);
    }
  } catch (error) {
    if (isAlreadyExists(error)) return; // a repeat of an audited event: nothing twice
    console.error('[checkin-testing] door-test audit write failed:', {
      operation: 'add doorTestAttempts',
      env: input.env,
      outcome: input.outcome,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
  }
}
