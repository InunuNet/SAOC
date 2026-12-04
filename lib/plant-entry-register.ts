import { CSV_BYTE_ORDER_MARK, csvField } from './csv-field.ts';
import { PLANT_ENTRY_LABELS } from './plant-entry-copy.ts';
import type { PlantEntryDoc } from './plant-entry.ts';

/**
 * The admin register (spec F5): every plant entry, one row per plant, each row carrying its
 * grower's columns, ordered by grower surname. The admin page and the download both build from
 * these functions so they can never disagree. Column headings are Lee-Ann's field labels.
 */

export const PLANT_ENTRY_YES = 'Yes';
export const PLANT_ENTRY_NO = 'No';

export interface RegisterRow {
  rowId: string;
  surname: string;
  name: string;
  societyName: string;
  contactCell: string;
  email: string;
  growerCode: string;
  plantName: string;
  classNumber: string;
  nationalShowJudging: string;
  saocJudging: string;
  plantId: string;
}

export interface RegisterColumn {
  id: keyof Omit<RegisterRow, 'rowId'>;
  label: string;
}

// Her field labels, in her form's order, with the grower's surname first because the register is
// ordered by it.
export const REGISTER_COLUMNS: readonly RegisterColumn[] = [
  { id: 'surname', label: PLANT_ENTRY_LABELS.surname },
  { id: 'name', label: PLANT_ENTRY_LABELS.name },
  { id: 'societyName', label: PLANT_ENTRY_LABELS.societyName },
  { id: 'contactCell', label: PLANT_ENTRY_LABELS.contactCell },
  { id: 'email', label: PLANT_ENTRY_LABELS.email },
  { id: 'growerCode', label: PLANT_ENTRY_LABELS.growerCode },
  { id: 'plantName', label: PLANT_ENTRY_LABELS.plantName },
  { id: 'classNumber', label: PLANT_ENTRY_LABELS.classNumber },
  { id: 'nationalShowJudging', label: PLANT_ENTRY_LABELS.nationalShowJudging },
  { id: 'saocJudging', label: PLANT_ENTRY_LABELS.saocJudging },
  { id: 'plantId', label: PLANT_ENTRY_LABELS.plantId },
];

type RegisterEntry = Pick<
  PlantEntryDoc,
  'name' | 'surname' | 'societyName' | 'contactCell' | 'email' | 'growerCode' | 'growerNumber' | 'plants'
>;

function compareText(left: string, right: string): number {
  return left.localeCompare(right, 'en', { sensitivity: 'base' });
}

/**
 * Surname order, ties broken by name and then by the issued grower number, so the order never
 * depends on the order Firestore returned. Within one grower the plants keep the order the
 * grower entered them. Returns a new array.
 */
export function sortEntriesBySurname<T extends RegisterEntry>(entries: readonly T[]): T[] {
  return [...entries].sort(
    (left, right) =>
      compareText(left.surname, right.surname) ||
      compareText(left.name, right.name) ||
      left.growerNumber - right.growerNumber,
  );
}

export function registerRows(entries: readonly RegisterEntry[]): RegisterRow[] {
  return sortEntriesBySurname(entries).flatMap((entry) =>
    entry.plants.map((plant) => ({
      rowId: plant.plantId,
      surname: entry.surname,
      name: entry.name,
      societyName: entry.societyName,
      contactCell: entry.contactCell,
      email: entry.email,
      growerCode: entry.growerCode,
      plantName: plant.plantName,
      classNumber: plant.classNumber,
      nationalShowJudging: plant.nationalShowJudging ? PLANT_ENTRY_YES : PLANT_ENTRY_NO,
      saocJudging: plant.saocJudging ? PLANT_ENTRY_YES : PLANT_ENTRY_NO,
      plantId: plant.plantId,
    })),
  );
}

/** BOM, her labels as the header, one neutralised and quoted row per plant, newline separated. */
export function buildRegisterCsv(rows: readonly RegisterRow[]): string {
  const header = REGISTER_COLUMNS.map((column) => csvField(column.label)).join(',');
  const lines = rows.map((row) => REGISTER_COLUMNS.map((column) => csvField(row[column.id])).join(','));
  return CSV_BYTE_ORDER_MARK + [header, ...lines].join('\n');
}
