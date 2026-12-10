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
const E164_MIN_DIGITS = 8;
const E164_MAX_DIGITS = 15;
const PHONE_INPUT_CHARACTERS = /^[+\d\s().-]*$/;
const DIGITS_ONLY = /^\d+$/;
const MAX_DIAL_CODE_LENGTH = 4;
const SA_NATIONAL_LENGTH = 9;
const SA_NATIONAL_PATTERN = /^[1-9]\d{8}$/;
const NANP_NATIONAL_LENGTH = 10;
const NANP_TERRITORY_NATIONAL_LENGTH = 7;
// A North American territory with an area code of its own (Jamaica 1876): "1" and three digits.
const NANP_TERRITORY_DIAL = /^1\d{3}$/;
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

const DIGIT_QUERY = /^\+?\d+$/;

/** Labels whose dial code equals `digits`, the preferred country for a shared code first. */
function exactDialMatches(digits: string): string[] {
  const exact = DIAL_COUNTRIES.filter((name) => COUNTRY_DIAL_CODES[name] === digits);
  const preferred = PREFERRED_COUNTRY_FOR_DIAL[digits];
  const ordered =
    preferred !== undefined && exact.includes(preferred)
      ? [preferred, ...exact.filter((name) => name !== preferred)]
      : exact;
  return ordered.map(dialOptionLabel);
}

/** Labels for a digit query: the exact code first, then codes it is a prefix of, then names. */
function filterByDigits(digits: string): string[] {
  const exact = exactDialMatches(digits);
  const seen = new Set(exact);
  const byCode = DIAL_OPTION_LABELS.filter(
    (label) => !seen.has(label) && (dialCodeForLabel(label) ?? '').startsWith(digits),
  );
  byCode.forEach((label) => seen.add(label));
  const rest = DIAL_OPTION_LABELS.filter(
    (label) => !seen.has(label) && normaliseCountrySearch(label).includes(digits),
  );
  return [...exact, ...byCode, ...rest];
}

/**
 * Picker labels matching `query` (name or code). A digit query ("+1", "44") ranks the exact dial
 * code first (a shared code shows its preferred country), then codes it prefixes, then names.
 * A name query ranks prefix matches before the rest.
 */
export function filterDialOptions(query: string): string[] {
  const compact = query.replace(/\s+/g, '');
  if (DIGIT_QUERY.test(compact)) return filterByDigits(compact.replace('+', ''));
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
  return `+${dial}${trimmed.slice(repeatedPrefixLength(dial, trimmed))}`;
}

/** Digits that follow the dial code for countries with a fixed national length, else null. */
function expectedNationalLength(dial: string): number | null {
  if (dial === '27') return SA_NATIONAL_LENGTH;
  if (dial === '1') return NANP_NATIONAL_LENGTH;
  if (NANP_TERRITORY_DIAL.test(dial)) return NANP_TERRITORY_NATIONAL_LENGTH;
  return null;
}

/**
 * How many leading digits of `national` repeat the dial code, or 0. Only where the national
 * length is fixed, so the repeat is unambiguous: South Africa (+27 then "27821234567"), the NANP
 * (+1 then "1212...") and a territory with its own area code (Jamaica +1876 then "876...").
 * Everywhere else a national number may legitimately begin with the dial code's digits
 * (Kazakhstan +7 701..., India +91 91..., Lucerne +41 41...), so nothing is stripped or rejected.
 */
function repeatedPrefixLength(dial: string, national: string): number {
  const expected = expectedNationalLength(dial);
  if (expected === null) return 0;
  const candidates = NANP_TERRITORY_DIAL.test(dial) ? [dial, dial.slice(1)] : [dial];
  for (const candidate of candidates) {
    if (national.startsWith(candidate) && national.length - candidate.length === expected) {
      return candidate.length;
    }
  }
  return 0;
}

/**
 * The one server-side phone check, used by registration, vendor apply, vendor register and the
 * sponsor form: E.164, a known dial code, the fixed national length where there is one (South
 * Africa 9 digits after +27, the NANP 10 or 7), and no national part that repeats the dial code.
 */
export function isValidPhone(value: unknown): value is string {
  if (!isE164Phone(value)) return false;
  const split = splitPhone(value);
  if (split === null) return false;
  const expected = expectedNationalLength(split.dial);
  if (expected !== null && split.national.length !== expected) return false;
  if (split.dial === '27' && !SA_NATIONAL_PATTERN.test(split.national)) return false;
  return repeatedPrefixLength(split.dial, split.national) === 0;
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

export interface TypedPhone {
  dial: string;
  national: string;
  /** Set when the text starts "+" or "00" but its code is not a known one: kept, not replaced. */
  unknownCode: string | null;
}

/**
 * Reads what a person typed or pasted into the number box. A "+" or "00" start means a full
 * international number: the dial code is taken from it and the rest is the national part.
 * Anything else stays national under `currentDial`. An international number whose code is not
 * known is never read as `currentDial`'s: `unknownCode` carries the compact text so the caller
 * can submit it as typed and let the field's own validation error show.
 */
export function interpretTyped(text: string, currentDial: string): TypedPhone {
  const compact = text.trim().replace(/[\s().-]/g, '');
  const international = compact.startsWith('+') || compact.startsWith('00');
  if (!international) return { dial: currentDial, national: text, unknownCode: null };
  const digits = compact.replace(/^(\+|00)/, '');
  const split = DIGITS_ONLY.test(digits) ? splitDigits(digits) : null;
  if (split !== null) return { ...split, unknownCode: null };
  return { dial: currentDial, national: text, unknownCode: compact.replace(/^00/, '+') };
}

export type PhoneProblem = 'sa-format' | 'too-long' | 'too-short' | 'unrecognised';

/** Plain copy for each way a phone number can be wrong, shown beside the field. */
export const PHONE_PROBLEM_MESSAGES: Readonly<Record<PhoneProblem, string>> = {
  'sa-format': 'Enter a 10-digit number, like 082 123 4567.',
  'too-long': 'Check the number: it looks too long.',
  'too-short': 'Check the number: it looks too short.',
  unrecognised: 'Check the number: it has a country code or character we do not recognise.',
};

/** What is wrong with `value`, or null when isValidPhone accepts it. */
export function phoneProblem(typed: string): PhoneProblem | null {
  if (isValidPhone(typed)) return null;
  const value: string = typed; // isValidPhone is a type guard, so its false branch narrows to never
  const split = splitPhone(value);
  if (split === null) return 'unrecognised';
  if (split.dial === '27') return 'sa-format';
  const expected = expectedNationalLength(split.dial);
  if (expected !== null) {
    return split.national.length > expected ? 'too-long' : 'too-short';
  }
  const digits = value.length - 1;
  if (digits > E164_MAX_DIGITS) return 'too-long';
  if (digits < E164_MIN_DIGITS) return 'too-short';
  return 'unrecognised';
}

/**
 * The raw validator message that says what is wrong with a phone number, e.g.
 * "contactCellPhone phone-problem sa-format". Validators push it just before the long-standing
 * "<field> must be a valid phone number" message, which stays for every caller that matches it.
 */
export function phoneProblemMessage(field: string, value: string): string {
  return `${field} phone-problem ${phoneProblem(value) ?? 'unrecognised'}`;
}

const PROBLEM_MARKER = /^\S+ phone-problem ([a-z-]+)$/;

/** The plain sentence for a raw message from phoneProblemMessage, or null if it is not one. */
export function phoneProblemSentence(rawMessage: string): string | null {
  const found = PROBLEM_MARKER.exec(rawMessage);
  if (found === null) return null;
  const problem = found[1] as PhoneProblem; // regex output; unknown values fall back below
  return PHONE_PROBLEM_MESSAGES[problem] ?? PHONE_PROBLEM_MESSAGES.unrecognised;
}

const LEGACY_PHONE_SUFFIX = ' must be a valid phone number';

/**
 * Drops the plain "must be a valid phone number" message of a field that also has a
 * phone-problem message, so each bad number is listed once, with what to fix.
 */
export function foldPhoneErrors(rawErrors: readonly string[]): string[] {
  const explained = new Set(
    rawErrors.filter((raw) => PROBLEM_MARKER.test(raw)).map((raw) => raw.split(' ')[0]),
  );
  return rawErrors.filter(
    (raw) => !(raw.endsWith(LEGACY_PHONE_SUFFIX) && explained.has(raw.split(' ')[0])),
  );
}
