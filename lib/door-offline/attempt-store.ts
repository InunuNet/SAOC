// Firestore adapter for audit records whose document id is the phone's event id. `create()` fails
// when the id exists, so a repeated event can never overwrite or double an audit line. Server only.
import { getFirestore } from 'firebase-admin/firestore';

import { CHECKIN_ATTEMPTS_COLLECTION, type CheckinAttemptRecord } from '@/lib/checkin-audit';
import { initAdmin } from '@/lib/firebase-admin';

/** gRPC status code Firestore reports for create() on an existing document. */
const ALREADY_EXISTS_CODE = 6;

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === ALREADY_EXISTS_CODE; // Firestore errors carry a numeric gRPC code
}

/** Writes the record under `eventId`. Returns 'exists' when that event was already audited. */
export async function createAttemptWithId(
  eventId: string,
  record: CheckinAttemptRecord
): Promise<'created' | 'exists'> {
  const db = getFirestore(initAdmin());
  try {
    await db.collection(CHECKIN_ATTEMPTS_COLLECTION).doc(eventId).create({ ...record, eventId });
    return 'created';
  } catch (error) {
    if (isAlreadyExists(error)) return 'exists';
    throw error;
  }
}
