import { COUNTRIES_DISPLAY_ORDER, normaliseCountrySearch } from './countries.ts';
import { COUNTRY_DIAL_CODES } from './country-dial-codes.ts';

/**
 * Phone numbers. Every phone field on both sites stores and submits one normalised value,
 * "+<dial code><national digits>" (E.164: a "+" and 8 to 15 digits). Brad, 30 Nov 2026: add the
 * country code to every phone field. Servers accept only that form on write; records saved
 * before this change keep their old free text and are shown as stored.
 */

export const DEFAULT_DIAL_COUNTRY = 'South Africa';
export const DEFAULT_DIAL_CODE = '27';

export const E164_PATTERN = /^\+[1-9]\d{7,14}$/;
const PHONE_INPUT_CHARACTERS = /^[+\d\s().-]*$/;
const DIGITS_ONLY = /^\d+$/;
const MAX_DIAL_CODE_LENGTH = 4;
// Italy and the Holy See keep the leading 0 of the national number in international form.
const KEEPS_LEADING_ZERO: ReadonlySet<string> = new Set(['39']);
// Several countries share a dial code; this is the one shown when only the code is known.
const PREFERRED_COUNTRY_FOR_DIAL: Readonly<Record<string, string>> = {
  '1': 'United States of America',
  '7': 'Russian Federation',
  '39': 'Italy',
  '44': 'United Kingdom of Great Britain and Northern Ireland',
  '47': 'Norway',
  '61': 'Australia',
  '64': 'New Zealand',
  '212': 'Morocco',
  '262': 'Réunion',
  '358': 'Finland',
  '590': 'Guadeloupe',
  '599': 'Curaçao',
  '672': 'Norfolk Island',
};

const DIAL_CODES: ReadonlySet<string> = new Set(Object.values(COUNTRY_DIAL_CODES));

/** Countries that have a dial code: South Africa first (the show is South African), then A-Z. */
const DIAL_COUNTRIES: readonly string[] = COUNTRIES_DISPLAY_ORDER.filter(
  (name) => COUNTRY_DIAL_CODES[name] !== undefined,
);

/** The picker's option text: country name and code, e.g. "South Africa (+27)". */
export function dialOptionLabel(country: string): string {
  return `${country} (+${COUNTRY_DIAL_CODES[country]})`;
}

export const DIAL_OPTION_LABELS: readonly string[] = DIAL_COUNTRIES.map(dialOptionLabel);

const COUNTRY_BY_LABEL: ReadonlyMap<string, string> = new Map(
  DIAL_COUNTRIES.map((name) => [dialOptionLabel(name), name]),
);

/** Dial code digits for a picker label, or undefined when the label is not a picker option. */
export function dialCodeForLabel(label: string): string | undefined {
  const country = COUNTRY_BY_LABEL.get(label);
  return country === undefined ? undefined : COUNTRY_DIAL_CODES[country];
}

/** Picker labels matching `query` (name or code): prefix matches first, then the rest. */
export function filterDialOptions(query: string): string[] {
  const needle = normaliseCountrySearch(query);
  if (needle === '') return [...DIAL_OPTION_LABELS];
  const starts: string[] = [];
  const contains: string[] = [];
  for (const label of DIAL_OPTION_LABELS) {
    const hay = normaliseCountrySearch(label);
    if (hay.startsWith(needle)) starts.push(label);
    else if (hay.includes(needle)) contains.push(label);
  }
  return [...starts, ...contains];
}

/** The picker label that stands for a dial code (South Africa for 27, the USA for 1, ...). */
export function dialLabelForCode(dial: string): string {
  const preferred = PREFERRED_COUNTRY_FOR_DIAL[dial];
  const country =
    preferred ?? DIAL_COUNTRIES.find((name) => COUNTRY_DIAL_CODES[name] === dial) ?? DEFAULT_DIAL_COUNTRY;
  return dialOptionLabel(country);
}

export const DEFAULT_DIAL_LABEL: string = dialOptionLabel(DEFAULT_DIAL_COUNTRY);

/** True for a normalised number: "+", then 8 to 15 digits, the first not 0. */
export function isE164Phone(value: unknown): value is string {
  return typeof value === 'string' && E164_PATTERN.test(value);
}

/**
 * Joins a dial code and what was typed after it into "+<dial><digits>". Spaces, brackets, dots and
 * dashes go; one leading 0 (the national trunk prefix, as in 082 or 020) goes too. Empty when no
 * digit was typed.
 */
export function composePhone(dial: string, national: string): string {
  const digits = national.replace(/\D/g, '');
  if (digits === '') return '';
  const trimmed = digits.startsWith('0') && !KEEPS_LEADING_ZERO.has(dial) ? digits.slice(1) : digits;
  return `+${dial}${trimmed}`;
}

/** Splits international digits (no "+") at the longest known dial code. */
function splitDigits(digits: string): { dial: string; national: string } | null {
  for (let length = MAX_DIAL_CODE_LENGTH; length >= 1; length -= 1) {
    const dial = digits.slice(0, length);
    if (DIAL_CODES.has(dial)) return { dial, national: digits.slice(length) };
  }
  return null;
}

/** Splits a "+..." value into its dial code and national digits; null for anything else. */
export function splitPhone(value: string): { dial: string; national: string } | null {
  if (!value.startsWith('+') || !DIGITS_ONLY.test(value.slice(1))) return null;
  return splitDigits(value.slice(1));
}

/**
 * Turns anything a person might type or paste into the normalised form, or null when it cannot
 * be one: "082 123 4567", "+27 82 123 4567" and "0027 82 123 4567" all give "+27821234567".
 * A number with no "+" or "00" is read as national, in `defaultDial`'s country.
 */
export function normalisePhoneInput(raw: string, defaultDial: string = DEFAULT_DIAL_CODE): string | null {
  const text = raw.trim();
  if (text === '' || !PHONE_INPUT_CHARACTERS.test(text)) return null;
  const compact = text.replace(/[\s().-]/g, '');
  let composed = '';
  if (compact.startsWith('+') || compact.startsWith('00')) {
    const digits = compact.startsWith('+') ? compact.slice(1) : compact.slice(2);
    if (!DIGITS_ONLY.test(digits)) return null;
    const split = splitDigits(digits);
    if (split === null) return null;
    composed = composePhone(split.dial, split.national);
  } else {
    if (!DIGITS_ONLY.test(compact)) return null;
    composed = composePhone(defaultDial, compact);
  }
  return isE164Phone(composed) ? composed : null;
}

/**
 * Reads what a person typed or pasted into the number box. A "+" or "00" start means a full
 * international number: the dial code is taken from it and the rest is the national part.
 * Anything else stays national under `currentDial`.
 */
export function interpretTyped(
  text: string,
  currentDial: string,
): { dial: string; national: string } {
  const compact = text.trim().replace(/[\s().-]/g, '');
  const international = compact.startsWith('+') || compact.startsWith('00');
  if (international) {
    const digits = compact.replace(/^(\+|00)/, '');
    const split = DIGITS_ONLY.test(digits) ? splitDigits(digits) : null;
    if (split !== null) return split;
  }
  return { dial: currentDial, national: text };
}
