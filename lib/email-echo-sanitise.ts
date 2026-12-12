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

import { canonicaliseLinkPunctuation } from './link-punctuation';

export const ECHO_NAME_MAX_LENGTH = 80;
export const ECHO_SUBJECT_MAX_LENGTH = 120;
export const ECHO_LABEL_MAX_LENGTH = 120;
/** The longest address the forms accept, so an echoed address is never cut short. */
export const ECHO_EMAIL_MAX_LENGTH = 254;

const ELLIPSIS = '\u2026';
const ONE_DOT_LEADER = '\u2024';
const FULLWIDTH_AT = '\uFF20';
const SCHEME_COLON = '\uA789';

/** Soft hyphen, zero-width, bidi-control and variation-selector characters: removed so they cannot split a scheme word. */
const INVISIBLE_CHARS = /\p{Default_Ignorable_Code_Point}/gu;
/** A lone surrogate half: it cannot be encoded, so it is replaced rather than passed on. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REPLACEMENT_CHAR = '\uFFFD';

/** Look-alike dots and at signs are already ASCII here: visibleForm canonicalises first, always. */
const DOT_LIKE = /\./g;
const AT_LIKE = /@/g;
const SCHEME_WORD_COLON = /\b(https?|javascript|data|mailto|ftp|file|tel|sms)(:)/gi;
/** What a mail client linkifies, tested on the folded copy: `://`, a scheme word, `www.`, an at sign, an IPv4 address. */
const LINK_FORM_PROBE =
  /:\/\/|\b(?:https?|javascript|data|mailto|ftp|file|tel|sms):|www\.|@|\d+(?:\.\d+){3,}/i;

function truncate(value: string, maxLength: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxLength) return value;
  return `${chars.slice(0, maxLength - 1).join('').trimEnd()}${ELLIPSIS}`;
}

/**
 * The text the mail client will see: invisibles gone, look-alike link punctuation canonicalised to
 * ASCII (always, no probe), and folded by NFKC only when that exposes a link.
 */
function visibleForm(raw: string): string {
  const stripped = canonicaliseLinkPunctuation(
    raw.replace(LONE_SURROGATE, REPLACEMENT_CHAR).replace(INVISIBLE_CHARS, ''),
  );
  const folded = stripped.normalize('NFKC').replace(INVISIBLE_CHARS, '');
  return folded !== stripped && LINK_FORM_PROBE.test(folded) ? folded : stripped;
}

function neutraliseEchoedText(raw: string, maxLength: number): string {
  const collapsed = visibleForm(raw).replace(/\s+/g, ' ').trim();
  const neutralised = collapsed
    .replace(/:\/\//g, ': //')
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
