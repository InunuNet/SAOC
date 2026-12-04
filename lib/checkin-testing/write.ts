/**
 * The one write path of the check-in testing switch: the `checkinTesting/{env}` document and an
 * append-only `checkinTestingLog` record go in ONE transaction, so a change can never exist
 * without its who-and-when record. The log is created, never updated or deleted.
 */

import type { Firestore } from 'firebase-admin/firestore';

import {
  CHECKIN_TESTING_COLLECTION,
  CHECKIN_TESTING_LOG_COLLECTION,
  clearCheckinTestingCache,
} from '@/lib/checkin-testing/resolve';
import type { CheckinTestingPlan } from '@/lib/checkin-testing/switch';

type AppliedPlan = Extract<CheckinTestingPlan, { ok: true }>;

export async function writeCheckinTestingChange(
  db: Pick<Firestore, 'collection' | 'runTransaction'>,
  plan: AppliedPlan,
): Promise<void> {
  const { state, log } = plan;
  const stateRef = db.collection(CHECKIN_TESTING_COLLECTION).doc(state.env);
  const logRef = db.collection(CHECKIN_TESTING_LOG_COLLECTION).doc();
  try {
    await db.runTransaction(async (tx) => {
      // Every field is set explicitly, so no builder leaves an undefined own-property.
      tx.set(stateRef, {
        env: state.env,
        on: state.on,
        startedAt: state.startedAt ?? null,
        endsAt: state.endsAt ?? null,
        updatedAt: state.updatedAt,
        updatedByUid: state.updatedByUid,
        updatedByEmail: state.updatedByEmail ?? null,
      });
      tx.create(logRef, {
        env: log.env,
        action: log.action,
        at: log.at,
        endsAt: log.endsAt ?? null,
        byUid: log.byUid,
        byEmail: log.byEmail ?? null,
      });
    });
  } finally {
    // Whatever happened, the next gate on this instance re-reads rather than trusting a stale entry.
    clearCheckinTestingCache(state.env);
  }
}
