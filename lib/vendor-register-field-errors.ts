import { INITIAL_STATE } from '@/lib/vendor-register-form-initial-state';
import { VENDOR_ADDRESS_ERROR_KEYS } from '@/lib/vendor-address';
import { foldPhoneErrors } from '@/lib/phone';
import { humaniseFieldError } from '@/lib/vendor-register-response';
import { capCountError } from '@/lib/vendor-stand-extras-caps';

/**
 * Where the registration form shows one reported error, most specific place first:
 *   1. 'field'   -- the single field the key names (its own inline message);
 *   2. 'cell'    -- a table cell, only when the key names the table AND the row. No message the
 *                   client validator or the server produces carries a row index for a cell, so
 *                   this level is never chosen today; a row is never guessed;
 *   3. 'table'   -- the table the key's cell belongs to, as one message line under that table;
 *   4. 'summary' -- the key names no place on the form: the error summary alone.
 */
export type VendorRegisterErrorTarget =
  | { kind: 'field'; id: string }
  | { kind: 'table'; id: string }
  | { kind: 'summary' };

/** Row-cell keys of each repeating-row table, as the validators name them (no row index). */
const TABLE_CELL_KEYS: Readonly<Record<string, readonly string[]>> = {
  electricalEquipmentEntries: ['equipment', 'quantity', 'wattage', 'runningTimePerDay'],
  gasEquipmentEntries: ['equipmentType', 'gasType', 'cylinderSize', 'cylinderCount'],
  vehicles: ['registrationNumber', 'vehicleType', 'vehicleTypeOther'],
};

const ROW_INDEX_SUFFIX = /\[\d+\]$/;

// State keys the form holds but renders no control for (the server still length-checks the
// deprecated vendorCategoryOther, and the stand-fee paymentReference, no longer asked on the form
// since the 10 Dec usability redesign): an error on one has no field to mark.
const UNRENDERED_STATE_KEYS: readonly string[] = [
  'vendorCategoryOther',
  'paymentReference',
  // An address is a group of part controls, each with its own key (VENDOR_ADDRESS_ERROR_KEYS).
  'physicalAddressParts',
  'postalAddressParts',
];

// Every other state key except the two table arrays is rendered as one control or group with id
// "vendor-register-<key>".
const FIELD_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(INITIAL_STATE).filter(
    (key) => !(key in TABLE_CELL_KEYS) && !UNRENDERED_STATE_KEYS.includes(key),
  ),
  // The address parts are separate controls, each with its own message.
  ...VENDOR_ADDRESS_ERROR_KEYS,
]);

/** The key a raw validator message starts with, minus any "[row]" suffix. */
export function rawErrorKey(rawMessage: string): string {
  return rawMessage.split(' ')[0].replace(ROW_INDEX_SUFFIX, '');
}

// The server's older whole-address message ("physicalAddress is required") lands on the street line.
const LEGACY_ADDRESS_TARGETS: Readonly<Record<string, string>> = {
  physicalAddress: 'physicalAddressStreet',
  postalAddress: 'postalAddressStreet',
};

export function vendorRegisterErrorTarget(key: string): VendorRegisterErrorTarget {
  const legacyTarget = LEGACY_ADDRESS_TARGETS[key];
  if (legacyTarget !== undefined) return { kind: 'field', id: legacyTarget };
  if (FIELD_KEYS.has(key)) {
    return { kind: 'field', id: key };
  }
  if (key in TABLE_CELL_KEYS) {
    return { kind: 'table', id: key };
  }
  for (const [tableId, cellKeys] of Object.entries(TABLE_CELL_KEYS)) {
    if (cellKeys.includes(key)) {
      return { kind: 'table', id: tableId };
    }
  }
  return { kind: 'summary' };
}

/**
 * The marks left once the vendor has edited some fields since the error list arrived: an edited
 * field (or table, whose rows edit under the table's key) loses its message, aria-invalid and red
 * border at once. The next submit brings a fresh list, which starts with nothing edited.
 */
export function withoutEditedFields(
  placed: ReadonlyMap<string, string>,
  edited: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  if (edited.size === 0) return placed;
  return new Map([...placed].filter(([key]) => !edited.has(key)));
}

/**
 * Splits raw validator messages into the sentence shown at each place on the form (keyed by
 * field key or table id) and the raw messages that name no place. Each sentence is exactly what
 * the error summary prints for that message (humaniseFieldError), so a field never disagrees
 * with the summary. A field keeps its first message; a table line joins its distinct sentences.
 */
export function placeVendorRegisterErrors(rawErrors: readonly string[]): {
  placed: Map<string, string>;
  unplaced: string[];
} {
  const sentences = new Map<string, string[]>();
  const unplaced: string[] = [];
  for (const raw of foldPhoneErrors(rawErrors)) {
    const target = vendorRegisterErrorTarget(rawErrorKey(raw));
    if (target.kind === 'summary') {
      unplaced.push(raw);
      continue;
    }
    const sentence = humaniseFieldError(raw);
    const existing = sentences.get(target.id) ?? [];
    if (target.kind === 'table') {
      if (!existing.includes(sentence)) existing.push(sentence);
    } else if (existing.length === 0) {
      existing.push(sentence);
    }
    sentences.set(target.id, existing);
  }
  const placed = new Map<string, string>();
  for (const [id, parts] of sentences) {
    placed.set(id, parts.join(' '));
  }
  return { placed, unplaced };
}

/**
 * Tables and chairs over the room on the chosen stand, as the sentence for each field. Worked out
 * from the live answers rather than from a submit result, so changing the stand size to a smaller
 * one shows the error at once and never changes the number the vendor chose.
 */
export function liveStandCapErrors(state: {
  boothSize: string;
  tableCount: string;
  chairCount: string;
}): Map<string, string> {
  const live = new Map<string, string>();
  for (const field of ['tableCount', 'chairCount'] as const) {
    const text = state[field].trim();
    if (!/^\d+$/.test(text)) continue;
    const problem = capCountError(field, Number(text), state.boothSize);
    if (problem !== null) live.set(field, humaniseFieldError(problem));
  }
  return live;
}
