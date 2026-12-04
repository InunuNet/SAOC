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
  const last = typeof data === 'object' && data !== null ? (data as { last?: unknown }).last : undefined;
  if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 0) {
    throw new Error('plant entry counter holds an invalid value');
  }
  return last + 1;
}

export async function commitPlantEntry(
  db: Firestore,
  input: PlantEntryDraft,
  now: Date,
): Promise<{ growerCode: string; plantIds: string[] }> {
  return db.runTransaction(async (tx) => {
    const counterRef = db.doc(PLANT_ENTRY_COUNTER_PATH);
    const growerNumber = nextGrowerNumber(await tx.get(counterRef));
    const entry = buildPlantEntry(input, { growerNumber, now });
    tx.create(db.collection(PLANT_ENTRIES_COLLECTION).doc(entry.growerCode), entry);
    tx.set(counterRef, { last: growerNumber });
    return { growerCode: entry.growerCode, plantIds: entry.plants.map((plant) => plant.plantId) };
  });
}
