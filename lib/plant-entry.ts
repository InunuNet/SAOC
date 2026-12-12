/**
 * Plant entry form rules (spec .agent/memory/project/specs/plant-entry-form/spec.md section 2).
 *
 * Pure, side-effect-free: no Firebase, no network, time always injected. The rules hold by
 * construction: every system-set value (grower code, plant IDs, society code, status, time)
 * is derived here from validated input and an injected grower number, never read from the
 * browser, and a code can only be formed from parts that make it a valid Firestore document id.
 * Copy lives in lib/plant-entry-copy.ts and comes only from Lee-Ann's document.
 */

import { stripUndefinedProperties } from './firestore-write-safety.ts';
import { isValidPhone } from './phone.ts';
import { isHostnameEmail, normaliseEmailInput } from './single-email-address.ts';

export const PLANT_ENTRIES_COLLECTION = 'plantEntries';
// Technical cap until Lee-Ann gives a number (spec section 2).
export const PLANT_ENTRY_MAX_PLANTS = 50;
// End of plant acceptance in her schedule: Wed 22 Sept 2027 12:00 SAST (UTC+2) = 10:00 UTC.
// The only place the closing instant is written; the route and the form page read it from here.
export const PLANT_ENTRY_CLOSES_AT: Date = new Date('2027-09-22T10:00:00Z');

export function isPlantEntryOpen(now: Date): boolean {
  return now.getTime() < PLANT_ENTRY_CLOSES_AT.getTime();
}

export interface PlantEntrySociety {
  readonly name: string;
  readonly code: string;
}

// Her table, her order, her spelling (Lee-Ann's document, revision of 1 Dec 2026). Names and
// codes are stored as she wrote them; a code is never derived from a name. There is no QQ.
export const PLANT_ENTRY_SOCIETIES: readonly PlantEntrySociety[] = [
  { name: 'Alfred County Orchid Society', code: 'AA' },
  { name: 'Border Orchid Society', code: 'BB' },
  { name: 'Die Vlakte Orchid Society', code: 'CC' },
  { name: 'Cape Orchid Society', code: 'DD' },
  { name: 'East Rand Orchid Society', code: 'EE' },
  { name: 'Eastern Province Orchid Society', code: 'FF' },
  { name: 'Gonubie Orchid Society', code: 'GG' },
  { name: 'Highway Orchid Society', code: 'HH' },
  { name: 'Lowveld Orchid Group', code: 'II' },
  { name: 'Natal Orchid Society', code: 'JJ' },
  { name: 'North Gauteng Orchid Society', code: 'KK' },
  { name: 'Orchid Society of the Southern Cape', code: 'LL' },
  { name: 'Phalaborwa Orchid Society', code: 'MM' },
  { name: 'Pietermaritzburg Orchid Society', code: 'NN' },
  { name: 'Plantae Orchid Group', code: 'OO' },
  { name: 'Rustenburg Orchid Society', code: 'PP' },
  { name: 'Tygerberg Orchid Group', code: 'RR' },
  { name: 'Walker Bay Orchid Society', code: 'SS' },
  { name: 'Wits Orchid Society', code: 'TT' },
  { name: 'Wolkberg Orchid Society', code: 'UU' },
  { name: 'Zululand Orchid Society', code: 'VV' },
  { name: 'Non-Affiliated (SAOC Member)', code: 'WW' },
];

/** Longest accepted value of each text field, in UTF-16 code units (String.length). */
export const PLANT_ENTRY_FIELD_MAX_LENGTHS = {
  name: 100,
  surname: 100,
  societyName: 100,
  plantName: 200,
  classNumber: 50,
  email: 254,
  contactCell: 30,
} as const;

// A random version 4 UUID, as crypto.randomUUID() writes it. One per mounted form.
const SUBMISSION_TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** True for a well-formed submission token; anything else (missing, wrong type, wrong shape) is not. */
export function isValidSubmissionToken(value: unknown): value is string {
  return typeof value === 'string' && SUBMISSION_TOKEN_PATTERN.test(value);
}

const SOCIETY_CODE_PATTERN = /^[A-Z]{2}$/;
const INITIALS_PATTERN = /^[A-Z]{2}$/;
const COMBINING_MARKS = /[̀-ͯ]/g;
export const ACCEPTED_KEYS = ['diseaseRemoval', 'lateEntries', 'collection', 'declaration'] as const;

// Latin letters that NFD does not decompose into base letter plus mark.
const FOLD_EXCEPTIONS: Readonly<Record<string, string>> = {
  ø: 'o',
  æ: 'ae',
  œ: 'oe',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ß: 'ss',
  ı: 'i',
};

/** Lower-cases, strips accents and maps the non-decomposing Latin letters to A to Z. */
function foldToAscii(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .replace(/[øæœłđðþßı]/g, (letter) => FOLD_EXCEPTIONS[letter] ?? letter)
    .toUpperCase();
}

function firstLetter(text: string): string {
  return foldToAscii(text.trim()).charAt(0);
}

/**
 * First letter of each of name and surname, upper case, accents folded to A to Z
 * ("Élise", "Ödendaal" gives "EO"). Empty for a part with no A to Z first letter.
 */
export function growerInitials(name: string, surname: string): string {
  const initials = `${firstLetter(name)}${firstLetter(surname)}`;
  return INITIALS_PATTERN.test(initials) ? initials : '';
}

/**
 * "LM3-SS": initials, grower number, a dash, society code. Throws for any part that would not
 * give a code made only of A to Z, digits and one dash, so a malformed code (or one with a
 * slash) can never become a Firestore document id.
 */
export function formatGrowerCode(parts: {
  name: string;
  surname: string;
  growerNumber: number;
  societyCode: string;
}): string {
  const initials = growerInitials(parts.name, parts.surname);
  if (initials === '') {
    throw new Error('formatGrowerCode: name and surname must each start with a letter');
  }
  if (!Number.isSafeInteger(parts.growerNumber) || parts.growerNumber < 1) {
    throw new Error('formatGrowerCode: growerNumber must be a positive integer');
  }
  if (!SOCIETY_CODE_PATTERN.test(parts.societyCode)) {
    throw new Error('formatGrowerCode: societyCode must be two capital letters');
  }
  return `${initials}${parts.growerNumber}-${parts.societyCode}`;
}

/** ["LM3-SS-1", "LM3-SS-2", ...]: the grower code and the line number counted from 1. */
export function plantIds(growerCode: string, count: number): string[] {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('plantIds: count must be a non-negative integer');
  }
  return Array.from({ length: count }, (_, index) => `${growerCode}-${index + 1}`);
}

export interface PlantEntryPlantDraft {
  plantName: string;
  classNumber: string;
  nationalShowJudging: boolean;
  saocJudging: boolean;
}

export interface PlantEntryDraft {
  name: string;
  surname: string;
  societyName: string;
  contactCell: string;
  email: string;
  plants: PlantEntryPlantDraft[];
  accepted: { diseaseRemoval: true; lateEntries: true; collection: true; declaration: true };
}

export interface PlantEntryDocPlant extends PlantEntryPlantDraft {
  plantId: string;
}

export interface PlantEntryDoc {
  name: string;
  surname: string;
  societyName: string;
  societyCode: string;
  contactCell: string;
  email: string;
  growerNumber: number;
  growerCode: string;
  plants: PlantEntryDocPlant[];
  accepted: PlantEntryDraft['accepted'];
  status: 'submitted';
  submittedAt: Date;
}

/**
 * Fail-fast validation of a raw, untyped payload. Collects every violation; never sanitises, only
 * accepts or rejects. Messages reuse the vendor application's wording patterns.
 */
export function validatePlantEntryInput(input: unknown): { valid: boolean; errors: string[] } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { valid: false, errors: ['input must be an object'] };
  }
  const record = input as Record<string, unknown>;
  const errors: string[] = [];

  requireNonEmptyString(record, 'name', PLANT_ENTRY_FIELD_MAX_LENGTHS.name, errors);
  requireNonEmptyString(record, 'surname', PLANT_ENTRY_FIELD_MAX_LENGTHS.surname, errors);
  requireInitialLetter(record, 'name', errors);
  requireInitialLetter(record, 'surname', errors);
  requireNonEmptyString(record, 'societyName', PLANT_ENTRY_FIELD_MAX_LENGTHS.societyName, errors);
  requireNonEmptyString(record, 'contactCell', PLANT_ENTRY_FIELD_MAX_LENGTHS.contactCell, errors);
  requireNonEmptyString(record, 'email', PLANT_ENTRY_FIELD_MAX_LENGTHS.email, errors);

  const society = record.societyName;
  if (
    typeof society === 'string' &&
    society.trim().length > 0 &&
    !PLANT_ENTRY_SOCIETIES.some((entry) => entry.name === society)
  ) {
    errors.push('societyName is invalid');
  }
  if (typeof record.email === 'string' && record.email.length > 0 && !isHostnameEmail(record.email)) {
    errors.push('email must be a valid email address');
  }
  if (typeof record.contactCell === 'string' && record.contactCell.length > 0 && !isValidPhone(record.contactCell)) {
    errors.push('contactCell must be a valid phone number');
  }

  validatePlants(record.plants, errors);
  validateAccepted(record.accepted, errors);
  return { valid: errors.length === 0, errors };
}

function requireNonEmptyString(
  record: Record<string, unknown>,
  field: string,
  maxLength: number,
  errors: string[],
  prefix = '',
): void {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push(`${prefix}${field} is required and must be a non-empty string`);
    return;
  }
  if (value.length > maxLength) {
    errors.push(`${prefix}${field} must be at most ${maxLength} characters`);
  }
}

function requireInitialLetter(record: Record<string, unknown>, field: string, errors: string[]): void {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) return;
  if (!/^[A-Z]$/.test(firstLetter(value))) errors.push(`${field} is invalid`);
}

function validatePlants(value: unknown, errors: string[]): void {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push('plants is required and must be a non-empty array');
    return;
  }
  if (value.length > PLANT_ENTRY_MAX_PLANTS) {
    errors.push(`plants must contain at most ${PLANT_ENTRY_MAX_PLANTS} rows`);
    return;
  }
  value.forEach((row: unknown, index) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      errors.push(`plants[${index}] must be an object`);
      return;
    }
    const plant = row as Record<string, unknown>;
    requireNonEmptyString(plant, 'plantName', PLANT_ENTRY_FIELD_MAX_LENGTHS.plantName, errors, `plants[${index}].`);
    requireNonEmptyString(plant, 'classNumber', PLANT_ENTRY_FIELD_MAX_LENGTHS.classNumber, errors, `plants[${index}].`);
    requireBoolean(plant, 'nationalShowJudging', errors, `plants[${index}].`);
    requireBoolean(plant, 'saocJudging', errors, `plants[${index}].`);
  });
}

function validateAccepted(value: unknown, errors: string[]): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    errors.push('accepted must be an object');
    return;
  }
  const accepted = value as Record<string, unknown>;
  for (const key of ACCEPTED_KEYS) {
    if (accepted[key] !== true) errors.push(`accepted.${key} must be true`);
  }
}

function requireBoolean(
  record: Record<string, unknown>,
  field: string,
  errors: string[],
  prefix: string,
): void {
  if (typeof record[field] !== 'boolean') errors.push(`${prefix}${field} must be a boolean`);
}

/**
 * Builds the `plantEntries/{growerCode}` document from a VALIDATED draft. Copies field by field,
 * never a spread, so nothing unknown survives. growerCode, plantId, societyCode, growerNumber,
 * status and submittedAt are system set and never read from `input`. Strings are trimmed.
 * No own property of the result is undefined.
 */
export function buildPlantEntry(
  input: PlantEntryDraft,
  system: { growerNumber: number; now: Date },
): PlantEntryDoc {
  const society = PLANT_ENTRY_SOCIETIES.find((entry) => entry.name === input.societyName);
  if (society === undefined) {
    throw new Error('buildPlantEntry: societyName is not in the society table');
  }
  const name = input.name.trim();
  const surname = input.surname.trim();
  const growerCode = formatGrowerCode({
    name,
    surname,
    growerNumber: system.growerNumber,
    societyCode: society.code,
  });
  const ids = plantIds(growerCode, input.plants.length);
  return stripUndefinedProperties({
    name,
    surname,
    societyName: society.name,
    societyCode: society.code,
    contactCell: input.contactCell.trim(),
    email: normaliseEmailInput(input.email),
    growerNumber: system.growerNumber,
    growerCode,
    plants: input.plants.map((plant, index) => ({
      plantName: plant.plantName.trim(),
      classNumber: plant.classNumber.trim(),
      nationalShowJudging: plant.nationalShowJudging === true,
      saocJudging: plant.saocJudging === true,
      plantId: ids[index],
    })),
    accepted: { diseaseRemoval: true, lateEntries: true, collection: true, declaration: true } as const,
    status: 'submitted' as const,
    submittedAt: new Date(system.now.getTime()),
  });
}
