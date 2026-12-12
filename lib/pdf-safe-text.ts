/**
 * Neutraliser for visitor-typed text drawn on a ticket PDF (security M1).
 *
 * The PDF is attached to a genuine SAOC-signed email, and PDF viewers turn typed links and
 * addresses into clickable ones. lib/email-echo-sanitise.ts swaps characters that are not in the
 * WinAnsi set, so it cannot be used here: the standard PDF fonts cannot encode them. This module
 * changes only text that looks like a link or an address, and only with WinAnsi characters (a
 * middle dot for a full stop, the word "at" for the at sign, a space inside "://"). An ordinary
 * name ("St. John", "Ph.D.", "Mary-Jane O'Brien", "José") prints exactly as typed.
 */

const MIDDLE_DOT = '·';
const MIN_DOMAIN_LABEL_LENGTH = 2;

/** Zero-width and bidi-control characters; removed so they cannot hide a link from the checks. */
const INVISIBLE_CHARS = /[​-‏‪-‮⁠﻿]/g;

const SCHEME = /^(?:https?|javascript|data|mailto|ftp|file|tel|sms):/i;
const WWW = /^www\./i;
const AT_BETWEEN_WORD_CHARS = /[\p{L}\p{N}_][@＠﹫][\p{L}\p{N}_]/u;
const DOMAIN_WITH_TLD = new RegExp(
  `[\\p{L}\\p{N}-]{${MIN_DOMAIN_LABEL_LENGTH},}\\.\\p{L}{2,}(?=$|[/:?#])`,
  'u',
);
const FULL_STOP_LIKE = /[.。．｡]/g;
const AT_LIKE = /[@＠﹫]/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

function looksLikeLink(token: string): boolean {
  const core = token.replace(TRAILING_PUNCTUATION, '');
  return (
    token.includes('://') ||
    SCHEME.test(core) ||
    WWW.test(core) ||
    AT_BETWEEN_WORD_CHARS.test(core) ||
    DOMAIN_WITH_TLD.test(core)
  );
}

function neutraliseToken(token: string): string {
  return token
    .replace(/:\/\//g, ': //')
    .replace(AT_LIKE, ' at ')
    .replace(FULL_STOP_LIKE, MIDDLE_DOT);
}

/** Text safe to draw on the ticket PDF: links and addresses defused, everything else untouched. */
export function pdfSafeText(raw: string): string {
  return raw
    .replace(INVISIBLE_CHARS, '')
    .split(/(\s+)/)
    .map((part) => (looksLikeLink(part) ? neutraliseToken(part) : part))
    .join('');
}
