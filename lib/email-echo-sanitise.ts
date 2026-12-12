/**
 * Neutraliser for visitor-typed text that a confirmation email echoes back (security M1).
 *
 * An acknowledgement repeats what the visitor typed inside a genuine SAOC-signed email sent to an
 * address the visitor chose, so a link typed into a name or subject would be delivered, clickable,
 * under SAOC's sending domain. Stripping links by pattern misses new domains and mangles real
 * text ("Dr.Jo", "M.Sc."), so nothing is deleted here. Instead the characters mail clients use to
 * recognise a link or address are swapped for look-alikes that are not linkified: the reader sees
 * the same text, the mail client sees no link. Whitespace is collapsed and the length is capped.
 * React already escapes markup, so angle brackets are left alone.
 */

export const ECHO_NAME_MAX_LENGTH = 80;
export const ECHO_SUBJECT_MAX_LENGTH = 120;
export const ECHO_LABEL_MAX_LENGTH = 120;
/** The longest address the forms accept, so an echoed address is never cut short. */
export const ECHO_EMAIL_MAX_LENGTH = 254;

const ELLIPSIS = '\u2026';
const ONE_DOT_LEADER = '\u2024';
const FULLWIDTH_AT = '\uFF20';
const SCHEME_COLON = '\uA789';
const WORD_JOINER = '\u2060';

/** Zero-width and bidi-control characters, removed so they cannot split a scheme word. */
const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

/** ASCII dot plus the full-width and ideographic dots that IDNA folds to an ASCII dot. */
const DOT_LIKE = /[.\u3002\uFF0E\uFF61]/g;
const AT_LIKE = /[@\uFF20\uFE6B]/g;
const SCHEME_WORD_COLON = /\b(https?|javascript|data|mailto|ftp|file|tel|sms)(:)/gi;

function truncate(value: string, maxLength: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxLength) return value;
  return `${chars.slice(0, maxLength - 1).join('').trimEnd()}${ELLIPSIS}`;
}

function neutraliseEchoedText(raw: string, maxLength: number): string {
  const collapsed = raw.replace(INVISIBLE_CHARS, '').replace(/\s+/g, ' ').trim();
  const neutralised = collapsed
    .replace(/:\/\//g, `:/${WORD_JOINER}/`)
    .replace(SCHEME_WORD_COLON, (_match, scheme: string) => `${scheme}${SCHEME_COLON}`)
    .replace(DOT_LIKE, ONE_DOT_LEADER)
    .replace(AT_LIKE, FULLWIDTH_AT);
  return truncate(neutralised, maxLength);
}

/** The visitor's name as echoed in an email. */
export function sanitiseEchoedName(raw: string): string {
  return neutraliseEchoedText(raw, ECHO_NAME_MAX_LENGTH);
}

/** The visitor's subject as echoed in an email. */
export function sanitiseEchoedSubject(raw: string): string {
  return neutraliseEchoedText(raw, ECHO_SUBJECT_MAX_LENGTH);
}

/** Any other short visitor-typed label echoed in an email (business, society, plant name). */
export function sanitiseEchoedLabel(raw: string): string {
  return neutraliseEchoedText(raw, ECHO_LABEL_MAX_LENGTH);
}

/** An email address echoed in a body: neutralised but, up to the form's 254-character limit, whole. */
export function sanitiseEchoedEmail(raw: string): string {
  return neutraliseEchoedText(raw, ECHO_EMAIL_MAX_LENGTH);
}
