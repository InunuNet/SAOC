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

export type DoorTestAttemptRecord = CheckinAttemptRecord & { env: DeployEnv };

export interface DoorTestAttemptInput {
  env: DeployEnv;
  bookingRef: string;
  outcome: CheckinAttemptOutcome;
  refusalReason: string | null;
  scannedByUid: string | null;
  now: Date;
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
    await db.collection(DOOR_TEST_ATTEMPTS_COLLECTION).add(buildDoorTestAttemptRecord(input));
  } catch (error) {
    console.error('[checkin-testing] door-test audit write failed:', {
      operation: 'add doorTestAttempts',
      env: input.env,
      outcome: input.outcome,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
  }
}
