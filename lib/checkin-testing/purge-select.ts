/**
 * Which documents the door-test purge may delete (offline-door-checkin spec T3). Pure: the script
 * reads the documents, this module decides. Only the two door-test collections qualify, only for
 * the requested environment, and only when the stored reference is a TEST reference. Everything
 * else from the same snapshot is either refused with a reason or (another environment's test
 * document) left alone silently. The switch log (`checkinTestingLog`) is never a candidate.
 */

import { isTestBookingRef } from '@/lib/booking-ref-normalize';
import type { DeployEnv } from '@/lib/checkin-testing/env';

export const DOOR_TEST_TICKETS_COLLECTION = 'doorTestTickets';
export const DOOR_TEST_ATTEMPTS_COLLECTION = 'doorTestAttempts';
export const DOOR_TEST_COLLECTIONS: readonly string[] = [
  DOOR_TEST_TICKETS_COLLECTION,
  DOOR_TEST_ATTEMPTS_COLLECTION,
];

export interface PurgeCandidate {
  collection: string;
  id: string;
  data: Record<string, unknown>;
}

export interface PurgeRef {
  collection: string;
  id: string;
}

export type PurgeRefusalReason = 'not-a-test-collection' | 'no-env' | 'not-a-test-ref';

export interface PurgeSelection {
  delete: PurgeRef[];
  refused: Array<PurgeRef & { reason: PurgeRefusalReason }>;
}

export function selectDoorTestPurge(input: { env: DeployEnv; docs: PurgeCandidate[] }): PurgeSelection {
  const selection: PurgeSelection = { delete: [], refused: [] };
  for (const { collection, id, data } of input.docs) {
    if (!DOOR_TEST_COLLECTIONS.includes(collection)) {
      selection.refused.push({ collection, id, reason: 'not-a-test-collection' });
      continue;
    }
    const env = data['env'];
    if (typeof env !== 'string' || env === '') {
      selection.refused.push({ collection, id, reason: 'no-env' });
      continue;
    }
    if (env !== input.env) continue;
    const ref = data['bookingRef'];
    if (typeof ref !== 'string' || !isTestBookingRef(ref)) {
      selection.refused.push({ collection, id, reason: 'not-a-test-ref' });
      continue;
    }
    selection.delete.push({ collection, id });
  }
  return selection;
}
