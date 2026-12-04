import type { Firestore } from 'firebase-admin/firestore';

import {
  PLANT_ENTRIES_COLLECTION,
  buildPlantEntry,
  type PlantEntryDraft,
} from './plant-entry.ts';

/**
 * Admin SDK side of the plant entry form. One transaction takes the next grower number from the
 * single counter and creates the entry at `plantEntries/{growerCode}`. The number is never
 * shared or reused: two concurrent submits read the same counter, so Firestore aborts and retries
 * one of them against the new value. `create` fails if the id exists, and that error is thrown,
 * never swallowed. The counter is written with an explicit `last`, never FieldValue.increment.
 */

export const PLANT_ENTRY_COUNTER_PATH = 'plantEntryCounters/growerNumber'; // field `last`

function nextGrowerNumber(snapshot: { exists: boolean; data(): unknown }): number {
  if (!snapshot.exists) return 1;
  const data = snapshot.data();
  // Narrowed to a non-null object by the typeof check; `last` is validated just below.
  const last = typeof data === 'object' && data !== null ? (data as { last?: unknown }).last : undefined;
  if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 0) {
    throw new Error('plant entry counter holds an invalid value');
  }
  return last + 1;
}

export const PLANT_ENTRY_SUBMISSIONS_COLLECTION = 'plantEntrySubmissions';

interface IssuedEntry {
  growerCode: string;
  plantIds: string[];
}

function issuedFrom(snapshot: { exists: boolean; data(): unknown }): IssuedEntry | undefined {
  if (!snapshot.exists) return undefined;
  const data = snapshot.data();
  // Narrowed to a non-null object by the typeof check; each field read below is type-checked.
  const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  const { growerCode, plantIds } = record;
  if (typeof growerCode !== 'string' || !Array.isArray(plantIds)) {
    throw new Error('plant entry submission record is malformed');
  }
  if (!plantIds.every((id): id is string => typeof id === 'string')) {
    throw new Error('plant entry submission record is malformed');
  }
  return { growerCode, plantIds };
}

/**
 * One form session is at most one entry. `submissionToken` (already validated as a random UUID)
 * names a record at `plantEntrySubmissions/{token}` that is read INSIDE the same transaction that
 * takes the counter: if it exists the entry already issued is returned and nothing is written,
 * whatever else this call carries (the first write wins); if not, the entry, the counter step and
 * the token record are committed together. Two concurrent calls with one token read the same
 * missing record, so Firestore retries the loser, which then finds it. The token is used for
 * nothing else.
 */
export async function commitPlantEntry(
  db: Firestore,
  input: PlantEntryDraft,
  now: Date,
  submissionToken: string,
): Promise<{ growerCode: string; plantIds: string[]; replayed: boolean }> {
  return db.runTransaction(async (tx) => {
    const tokenRef = db.collection(PLANT_ENTRY_SUBMISSIONS_COLLECTION).doc(submissionToken);
    const counterRef = db.doc(PLANT_ENTRY_COUNTER_PATH);
    const earlier = issuedFrom(await tx.get(tokenRef));
    if (earlier !== undefined) return { ...earlier, replayed: true };
    const growerNumber = nextGrowerNumber(await tx.get(counterRef));
    const entry = buildPlantEntry(input, { growerNumber, now });
    const plantIds = entry.plants.map((plant) => plant.plantId);
    tx.create(db.collection(PLANT_ENTRIES_COLLECTION).doc(entry.growerCode), entry);
    tx.create(tokenRef, { growerCode: entry.growerCode, plantIds });
    tx.set(counterRef, { last: growerNumber });
    return { growerCode: entry.growerCode, plantIds, replayed: false };
  });
}
