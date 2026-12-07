import type { Firestore } from 'firebase-admin/firestore';

import { formRecordVisibleIn, type DeployEnv } from './deploy-env.ts';
import { ACCEPTED_KEYS, PLANT_ENTRIES_COLLECTION, type PlantEntryDoc } from './plant-entry.ts';
import { registerRows, type RegisterRow, type StoredAcceptance } from './plant-entry-register.ts';

/**
 * Admin SDK read of the plant entries for the register page and the download. Personal data: the
 * only identifier that ever reaches an error message is the document id (the grower code).
 */

type StoredEntry = Pick<
  PlantEntryDoc,
  'name' | 'surname' | 'societyName' | 'contactCell' | 'email' | 'growerCode' | 'growerNumber' | 'plants'
> & { accepted: StoredAcceptance; submittedAt: Date | null };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(record: Record<string, unknown>, field: string, where: string): string {
  const value = record[field];
  if (typeof value !== 'string') throw new Error(`${where} has an invalid ${field}`);
  return value;
}

/** The four stored tick boxes as booleans; null when the field is absent or not a map. */
function parseAcceptance(value: unknown): StoredAcceptance {
  if (!isRecord(value)) return null;
  return {
    diseaseRemoval: value[ACCEPTED_KEYS[0]] === true,
    lateEntries: value[ACCEPTED_KEYS[1]] === true,
    collection: value[ACCEPTED_KEYS[2]] === true,
    declaration: value[ACCEPTED_KEYS[3]] === true,
  };
}

/** A Firestore Timestamp (read by the Admin SDK) or a Date; null when absent or unreadable. */
function parseSubmittedAt(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (isRecord(value) && typeof value.toDate === 'function') {
    const date: unknown = value.toDate();
    return date instanceof Date ? date : null;
  }
  return null;
}

/** Fail fast on a malformed document: a row that silently vanished from the register is worse. */
export function parseStoredEntry(id: string, data: unknown): StoredEntry {
  const where = `plant entry ${id}`;
  if (!isRecord(data)) throw new Error(`${where} is not an object`);
  const growerNumber = data.growerNumber;
  if (typeof growerNumber !== 'number' || !Number.isFinite(growerNumber)) {
    throw new Error(`${where} has an invalid growerNumber`);
  }
  if (!Array.isArray(data.plants)) throw new Error(`${where} has invalid plants`);
  const plants = data.plants.map((plant: unknown, index: number) => {
    const plantWhere = `${where} plant ${index}`;
    if (!isRecord(plant)) throw new Error(`${plantWhere} is not an object`);
    return {
      plantName: text(plant, 'plantName', plantWhere),
      classNumber: text(plant, 'classNumber', plantWhere),
      plantId: text(plant, 'plantId', plantWhere),
      nationalShowJudging: plant.nationalShowJudging === true,
      saocJudging: plant.saocJudging === true,
    };
  });
  return {
    name: text(data, 'name', where),
    surname: text(data, 'surname', where),
    societyName: text(data, 'societyName', where),
    contactCell: text(data, 'contactCell', where),
    email: text(data, 'email', where),
    growerCode: text(data, 'growerCode', where),
    growerNumber,
    plants,
    accepted: parseAcceptance(data.accepted),
    submittedAt: parseSubmittedAt(data.submittedAt),
  };
}

/**
 * One environment's register, never a mix (split F5). The stamp is checked before the entry is
 * parsed, so a malformed entry of the other environment never blocks this one. An entry with no
 * `deployEnv` predates the split and is live.
 */
export async function fetchRegisterRows(db: Firestore, env: DeployEnv): Promise<RegisterRow[]> {
  const snapshot = await db.collection(PLANT_ENTRIES_COLLECTION).get();
  return registerRows(
    snapshot.docs
      .filter((doc) => formRecordVisibleIn(env, doc.data().deployEnv))
      .map((doc) => parseStoredEntry(doc.id, doc.data())),
  );
}
