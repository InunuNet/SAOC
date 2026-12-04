import type { Firestore } from 'firebase-admin/firestore';

import { PLANT_ENTRIES_COLLECTION, type PlantEntryDoc } from './plant-entry.ts';
import { registerRows, type RegisterRow } from './plant-entry-register.ts';

/**
 * Admin SDK read of the plant entries for the register page and the download. Personal data: the
 * only identifier that ever reaches an error message is the document id (the grower code).
 */

type StoredEntry = Pick<
  PlantEntryDoc,
  'name' | 'surname' | 'societyName' | 'contactCell' | 'email' | 'growerCode' | 'growerNumber' | 'plants'
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(record: Record<string, unknown>, field: string, where: string): string {
  const value = record[field];
  if (typeof value !== 'string') throw new Error(`${where} has an invalid ${field}`);
  return value;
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
  };
}

export async function fetchRegisterRows(db: Firestore): Promise<RegisterRow[]> {
  const snapshot = await db.collection(PLANT_ENTRIES_COLLECTION).get();
  return registerRows(snapshot.docs.map((doc) => parseStoredEntry(doc.id, doc.data())));
}
