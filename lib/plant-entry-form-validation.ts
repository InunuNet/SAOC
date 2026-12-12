/**
 * Plant entry form, browser side: the form values, the payload sent to POST /api/plant-entries,
 * the pre-submit check and the mapping of raw validator messages to the field that shows them.
 *
 * The check IS the server's validatePlantEntryInput run on the payload the form would send, so
 * the two can never drift (the vendor apply form keeps a hand-copied mirror; this one is exact).
 * Every sentence shown comes from lib/plant-entry-copy.ts (her labels, her terms, her
 * declaration) or from the vendor form's existing house lines ("X is required.", "X is invalid.",
 * "X must be accepted."). Pure: no React, no network.
 */

import { PLANT_ENTRY_MAX_PLANTS, validatePlantEntryInput } from './plant-entry.ts';
import { normaliseEmailInput } from './single-email-address.ts';
import {
  PLANT_ENTRY_DECLARATION,
  PLANT_ENTRY_LABELS,
  PLANT_ENTRY_TERMS,
} from './plant-entry-copy.ts';
import { PLANT_ENTRY_ERROR_FIELDS } from './plant-entry-messages.ts';

export type JudgingChoice = '' | 'true' | 'false';

export interface PlantEntryFormPlant {
  plantName: string;
  classNumber: string;
  nationalShowJudging: JudgingChoice;
  saocJudging: JudgingChoice;
}

export interface PlantEntryFormValues {
  name: string;
  surname: string;
  societyName: string;
  contactCell: string;
  email: string;
  plants: PlantEntryFormPlant[];
  diseaseRemoval: boolean;
  lateEntries: boolean;
  collection: boolean;
  declaration: boolean;
}

export const EMPTY_PLANT_ROW: PlantEntryFormPlant = {
  plantName: '',
  classNumber: '',
  nationalShowJudging: '',
  saocJudging: '',
};

export const INITIAL_PLANT_ENTRY_VALUES: PlantEntryFormValues = {
  name: '',
  surname: '',
  societyName: '',
  contactCell: '',
  email: '',
  plants: [{ ...EMPTY_PLANT_ROW }],
  diseaseRemoval: false,
  lateEntries: false,
  collection: false,
  declaration: false,
};

const MIN_PLANT_ROWS = 1;
const PLANT_ROW_FIELDS = ['plantName', 'classNumber', 'nationalShowJudging', 'saocJudging'] as const;
type PlantRowField = (typeof PLANT_ROW_FIELDS)[number];
const GROWER_FIELDS = ['name', 'surname', 'societyName', 'contactCell', 'email'] as const;
const ACCEPT_FIELDS = ['diseaseRemoval', 'lateEntries', 'collection', 'declaration'] as const;
type AcceptField = (typeof ACCEPT_FIELDS)[number];

/** Appends an empty plant line unless the cap is reached. */
export function addPlantRow(rows: readonly PlantEntryFormPlant[]): PlantEntryFormPlant[] {
  if (rows.length >= PLANT_ENTRY_MAX_PLANTS) return [...rows];
  return [...rows, { ...EMPTY_PLANT_ROW }];
}

/** Removes one plant line; the last remaining line cannot be removed. */
export function removePlantRow(
  rows: readonly PlantEntryFormPlant[],
  index: number,
): PlantEntryFormPlant[] {
  if (rows.length <= MIN_PLANT_ROWS) return [...rows];
  return rows.filter((_, position) => position !== index);
}

function judgingToBoolean(choice: JudgingChoice): boolean | undefined {
  if (choice === 'true') return true;
  if (choice === 'false') return false;
  return undefined;
}

/**
 * The JSON body the form posts. Grower strings are sent as typed except email and cell, which
 * are trimmed as the vendor form does. No code, id, status or time is ever included: the server
 * issues them. An unanswered judging choice is left out so the server rule flags it.
 */
export function buildPlantEntryPayload(values: PlantEntryFormValues) {
  return {
    name: values.name,
    surname: values.surname,
    societyName: values.societyName,
    contactCell: values.contactCell.trim(),
    email: normaliseEmailInput(values.email),
    plants: values.plants.map((plant) => ({
      plantName: plant.plantName,
      classNumber: plant.classNumber,
      nationalShowJudging: judgingToBoolean(plant.nationalShowJudging),
      saocJudging: judgingToBoolean(plant.saocJudging),
    })),
    accepted: {
      diseaseRemoval: values.diseaseRemoval,
      lateEntries: values.lateEntries,
      collection: values.collection,
      declaration: values.declaration,
    },
  };
}

/**
 * THE request body: the one function that builds what the form POSTs. It is the grower payload
 * plus the honeypot field's current value (`_hp`, which the server reads to drop a bot) and the
 * submission token this form session was given (one session, at most one entry). Nothing else
 * may be added by the caller, so the honeypot can never be left out.
 */
export function buildPlantEntryRequestBody(
  values: PlantEntryFormValues,
  honeypot: string,
  submissionToken: string,
) {
  return { ...buildPlantEntryPayload(values), _hp: honeypot, submissionToken };
}

const UUID_BYTES = 16;
const UUID_VERSION_BYTE = 6;
const UUID_VARIANT_BYTE = 8;
const UUID_VERSION_MASK = 0x0f;
const UUID_VERSION_4 = 0x40;
const UUID_VARIANT_MASK = 0x3f;
const UUID_VARIANT_RFC = 0x80;
const UUID_DASH_AFTER = new Set([4, 6, 8, 10]);

/**
 * A fresh random version 4 UUID. crypto.randomUUID() exists only in secure contexts (https,
 * localhost), so a page served over plain http, such as a LAN preview, falls back to
 * crypto.getRandomValues, which every browser offers everywhere.
 */
export function newSubmissionToken(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(UUID_BYTES));
  bytes[UUID_VERSION_BYTE] = (bytes[UUID_VERSION_BYTE] & UUID_VERSION_MASK) | UUID_VERSION_4;
  bytes[UUID_VARIANT_BYTE] = (bytes[UUID_VARIANT_BYTE] & UUID_VARIANT_MASK) | UUID_VARIANT_RFC;
  let token = '';
  bytes.forEach((byte, index) => {
    if (UUID_DASH_AFTER.has(index)) token += '-';
    token += byte.toString(16).padStart(2, '0');
  });
  return token;
}

/** Raw validator messages for the payload the form would send; empty when it can be submitted. */
export function validatePlantEntryFormClientSide(values: PlantEntryFormValues): string[] {
  return validatePlantEntryInput(buildPlantEntryPayload(values)).errors;
}

export interface PlantEntryFieldError {
  /** `name`, `plants`, `plants.0.plantName`, `diseaseRemoval`, or `form` for an unmapped message. */
  key: string;
  message: string;
}

const ACCEPT_LABELS: Record<AcceptField, string> = {
  diseaseRemoval: termText('diseaseRemoval'),
  lateEntries: termText('lateEntries'),
  collection: termText('collection'),
  declaration: PLANT_ENTRY_DECLARATION,
};

function termText(accepts: 'diseaseRemoval' | 'lateEntries' | 'collection'): string {
  const term = PLANT_ENTRY_TERMS.find((entry) => entry.accepts === accepts);
  if (term === undefined) throw new Error(`plant entry copy has no term that accepts ${accepts}`);
  return term.text;
}

const GROWER_LABELS: Record<(typeof GROWER_FIELDS)[number], string> = {
  name: PLANT_ENTRY_LABELS.name,
  surname: PLANT_ENTRY_LABELS.surname,
  societyName: PLANT_ENTRY_LABELS.societyName,
  contactCell: PLANT_ENTRY_LABELS.contactCell,
  email: PLANT_ENTRY_LABELS.email,
};

const PLANT_LABELS: Record<PlantRowField, string> = {
  plantName: PLANT_ENTRY_LABELS.plantName,
  classNumber: PLANT_ENTRY_LABELS.classNumber,
  nationalShowJudging: PLANT_ENTRY_LABELS.nationalShowJudging,
  saocJudging: PLANT_ENTRY_LABELS.saocJudging,
};

const GENERIC_ERROR = PLANT_ENTRY_ERROR_FIELDS;
const PLANT_ROW_ERROR = /^plants\[(\d+)\]\.(\w+) /;
const ACCEPTED_ERROR = /^accepted\.(\w+) /;
const FIELD_ERROR = /^(\w+) /;

const TRAILING_FULL_STOPS = /[.\s]+$/;

/**
 * The accepted-error sentence, built as the vendor form builds it (lib/vendor-register-response.ts
 * line 194: `${label} must be accepted.`), except that a label that is a whole term sentence loses
 * its own closing full stop first, so the error never reads "<term>. must be accepted.". The term
 * text shown beside the box is untouched.
 */
export function acceptedErrorSentence(label: string): string {
  return `${label.replace(TRAILING_FULL_STOPS, '')} must be accepted.`;
}

function sentence(label: string, raw: string): string {
  if (raw.includes('must be true')) return acceptedErrorSentence(label);
  if (raw.includes('is required') || raw.includes('must be a boolean')) return `${label} is required.`;
  return `${label} is invalid.`;
}

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}

/** Maps one raw message to the field key that shows it and the sentence for that field. */
function describe(raw: string): PlantEntryFieldError {
  const row = PLANT_ROW_ERROR.exec(raw);
  if (row && isOneOf(PLANT_ROW_FIELDS, row[2])) {
    const index = Number(row[1]);
    // Her label plus the line number, so two lines' errors differ in the summary.
    return { key: `plants.${index}.${row[2]}`, message: sentence(`${PLANT_LABELS[row[2]]} ${index + 1}`, raw) };
  }
  const accepted = ACCEPTED_ERROR.exec(raw);
  if (accepted && isOneOf(ACCEPT_FIELDS, accepted[1])) {
    return { key: accepted[1], message: sentence(ACCEPT_LABELS[accepted[1]], raw) };
  }
  const field = FIELD_ERROR.exec(raw);
  if (field && isOneOf(GROWER_FIELDS, field[1])) {
    return { key: field[1], message: sentence(GROWER_LABELS[field[1]], raw) };
  }
  if (field && field[1] === 'plants') {
    return { key: 'plants', message: sentence(PLANT_ENTRY_LABELS.plantGroup, raw) };
  }
  return { key: 'form', message: GENERIC_ERROR };
}

/** Position of a field key on screen, so a summary lists problems top to bottom. */
function rank(key: string): number {
  const growerAt = GROWER_FIELDS.findIndex((field) => field === key);
  if (growerAt >= 0) return growerAt;
  if (key === 'plants') return GROWER_FIELDS.length;
  const row = /^plants\.(\d+)\.(\w+)$/.exec(key);
  if (row) {
    const rowFieldAt = PLANT_ROW_FIELDS.findIndex((field) => field === row[2]);
    return GROWER_FIELDS.length + 1 + Number(row[1]) * PLANT_ROW_FIELDS.length + rowFieldAt;
  }
  const acceptAt = ACCEPT_FIELDS.findIndex((field) => field === key);
  const afterRows = GROWER_FIELDS.length + 1 + PLANT_ENTRY_MAX_PLANTS * PLANT_ROW_FIELDS.length;
  return acceptAt >= 0 ? afterRows + acceptAt : afterRows + ACCEPT_FIELDS.length;
}

/** One sentence per field (first message wins), ordered as the fields appear on screen. */
export function plantEntryErrorsByField(rawErrors: readonly string[]): PlantEntryFieldError[] {
  const byKey = new Map<string, PlantEntryFieldError>();
  for (const raw of rawErrors) {
    const described = describe(raw);
    if (!byKey.has(described.key)) byKey.set(described.key, described);
  }
  return [...byKey.values()].sort((a, b) => rank(a.key) - rank(b.key));
}

/** The DOM id of the control an error points at (the fieldset for a judging choice). */
export function plantEntryFieldId(key: string): string {
  return `vendor-register-${key.replace(/\./g, '-')}`;
}
