/**
 * Neutraliser for visitor-typed text drawn on a ticket PDF (security M1).
 *
 * The PDF is attached to a genuine SAOC-signed email, and PDF viewers turn typed links and
 * addresses into clickable ones. lib/email-echo-sanitise.ts swaps characters that are not in the
 * WinAnsi set, so it cannot be used here: the standard PDF fonts cannot encode them. This module
 * changes only text that looks like a link or an address, and only with WinAnsi characters (a
 * middle dot for a full stop, the word "at" for the at sign, a space inside "://"). An ordinary
 * name ("St. John", "Dr.Smith", "Ph.D.", "Mary-Jane O'Brien", "José") prints exactly as typed.
 *
 * Link-like text is found anywhere in the string, not only as a whole word, so punctuation around
 * it ("<www.evil.com>", "Jo|www.evil.com|", "evil.com>login") cannot hide it. A bare dotted word
 * counts as an address only when its last label is a real top-level domain, or when it carries a
 * port or path. Invisible characters are removed first, because a soft hyphen or zero-width space
 * splits a link on screen while a PDF text extractor drops it and sees the link again.
 */

import { ASCII_TLDS } from '@/lib/tld-list';

const MIDDLE_DOT = '·';
const MIN_DOMAIN_LABEL_LENGTH = 2;
const IDN_PREFIX = 'xn--';

/** Every format character (soft hyphen, zero-width, bidi controls, word joiners, BOM) plus the
 *  combining grapheme joiner and the Hangul fillers, none of which print. */
const INVISIBLE_CHARS = /[\p{Cf}͏ᅟᅠㅤﾠ]/gu;

const DOT_CLASS = String.raw`.。．｡`;
const AT_CLASS = String.raw`@＠﹫`;
/** Characters that can continue a host or path once a link has started. */
const RUN = String.raw`[\p{L}\p{N}\-_~/?#%&=+:${DOT_CLASS}${AT_CLASS}]`;
const SCHEME_WORDS = 'https?|javascript|data|mailto|ftp|file|tel|sms';

const EMAIL = new RegExp(
  `[\\p{L}\\p{N}_%+.-]*[\\p{L}\\p{N}_][${AT_CLASS}][\\p{L}\\p{N}_-]+(?:[${DOT_CLASS}][\\p{L}\\p{N}_-]+)*`,
  'gu',
);
const SCHEME_OR_WWW = new RegExp(
  `(?:[\\p{L}\\p{N}+.-]*://|(?<![\\p{L}\\p{N}])(?:${SCHEME_WORDS}):|(?<![\\p{L}\\p{N}])[wWｗＷ]{3}[${DOT_CLASS}])${RUN}*`,
  'giu',
);
const IPV4 = /(?<![\p{N}.])\d{1,3}(?:\.\d{1,3}){3}(?![\p{N}])/gu;
const DOTTED_CANDIDATE = new RegExp(
  `(?<![\\p{L}\\p{N}-])(?:[\\p{L}\\p{N}-]+[${DOT_CLASS}])+[\\p{L}\\p{N}-]+(?::\\d{1,5})?(?:[/?#]${RUN}*)?`,
  'gu',
);
const HOST_AND_REST = new RegExp(
  `^((?:[\\p{L}\\p{N}-]+[${DOT_CLASS}])+[\\p{L}\\p{N}-]+)(.*)$`,
  'su',
);
const DOT_SPLIT = new RegExp(`[${DOT_CLASS}]`, 'u');
const FULL_STOP_LIKE = new RegExp(`[${DOT_CLASS}]`, 'gu');
const AT_LIKE = new RegExp(`[${AT_CLASS}]`, 'gu');
const LETTERS_ONLY = /^\p{L}{2,}$/u;
const HAS_LATIN = /\p{Script=Latin}/u;

function neutralise(span: string): string {
  return span
    .replace(/:\/\//g, ': //')
    .replace(AT_LIKE, ' at ')
    .replace(FULL_STOP_LIKE, MIDDLE_DOT);
}

/** A real top-level domain: on the IANA list, any xn-- label, or letters of a non-Latin script. */
function isTopLevelDomain(label: string): boolean {
  const lower = label.toLowerCase();
  if (ASCII_TLDS.has(lower)) return true;
  if (lower.startsWith(IDN_PREFIX) && lower.length > IDN_PREFIX.length) return true;
  return LETTERS_ONLY.test(label) && !HAS_LATIN.test(label);
}

function hostEndsInTopLevelDomain(host: string): boolean {
  const labels = host.split(DOT_SPLIT);
  for (let i = 1; i < labels.length; i += 1) {
    const before = Array.from(labels[i - 1] ?? '').length;
    if (before >= MIN_DOMAIN_LABEL_LENGTH && isTopLevelDomain(labels[i] ?? '')) return true;
  }
  return false;
}

function neutraliseDotted(candidate: string): string {
  const parts = HOST_AND_REST.exec(candidate);
  if (!parts) return candidate;
  const [, host = '', rest = ''] = parts;
  const hasPortOrPath = rest !== '';
  return hasPortOrPath || hostEndsInTopLevelDomain(host) ? neutralise(candidate) : candidate;
}

/** Text safe to draw on the ticket PDF: links and addresses defused, everything else untouched. */
export function pdfSafeText(raw: string): string {
  return raw
    .replace(INVISIBLE_CHARS, '')
    .replace(EMAIL, neutralise)
    .replace(SCHEME_OR_WWW, neutralise)
    .replace(IPV4, neutralise)
    .replace(DOTTED_CANDIDATE, neutraliseDotted);
}
