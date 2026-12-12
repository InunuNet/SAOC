/**
 * Neutraliser for visitor-typed text drawn on a ticket PDF (security M1).
 *
 * The PDF is attached to a genuine SAOC-signed email, and PDF viewers turn typed links and
 * addresses into clickable ones. lib/email-echo-sanitise.ts swaps characters that are not in the
 * WinAnsi set, so it cannot be used here: the standard PDF fonts cannot encode them. This module
 * changes only text that looks like a link or an address, and only with WinAnsi characters (a
 * middle dot for a full stop, the word "at" for the at sign, a space inside "://"). An ordinary
 * name ("St. John", "Dr.Smith", "Mr.Ng", "Tom.Ford", "Ph.D.", "José") prints exactly as typed.
 *
 * What is neutralised, because it is what viewers make clickable: a "://" or any "scheme:" word
 * (http, https, javascript, data, mailto, ftp, file, tel, sms), "www." anywhere, an email shape
 * (x@y.z) and an IPv4 address with or without a port. Link-like text is found anywhere in the
 * string, not only as a whole word, so punctuation around it cannot hide it.
 *
 * Detection runs on a matching copy: default-ignorable characters (soft hyphen, zero-width, variation
 * selectors, bidi controls, fillers) are removed, then the text is NFKC-normalised so fullwidth
 * letters, fullwidth colon and slash and the like fold to ASCII. When the copy holds no link form
 * the name is printed as typed, with only the default-ignorables removed (they do not print, but a
 * text extractor would see through them). When it does, the normalised copy is neutralised.
 *
 * Accepted scope: a bare dotted domain such as "evil.com" or "evil.ｃｏｍ" (no scheme, no www.,
 * no at sign, not an IP) is left as typed. Telling it from a real name ("Mnr.Bosch", "Rose.Gold",
 * "Dr.Kim", "Tom.Ford") needs the whole top-level-domain list, which changes too many real names,
 * and no PDF viewer makes a bare domain clickable.
 */

const MIDDLE_DOT = '·';

const DEFAULT_IGNORABLES = /\p{Default_Ignorable_Code_Point}/gu;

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
const FULL_STOP_LIKE = new RegExp(`[${DOT_CLASS}]`, 'gu');
const AT_LIKE = new RegExp(`[${AT_CLASS}]`, 'gu');

function neutralise(span: string): string {
  return span
    .replace(/:\/\//g, ': //')
    .replace(AT_LIKE, ' at ')
    .replace(FULL_STOP_LIKE, MIDDLE_DOT);
}

/** Text safe to draw on the ticket PDF: links and addresses defused, everything else untouched. */
export function pdfSafeText(raw: string): string {
  const visible = raw.replace(DEFAULT_IGNORABLES, '');
  const matching = visible.normalize('NFKC');
  const defused = matching
    .replace(EMAIL, neutralise)
    .replace(SCHEME_OR_WWW, neutralise)
    .replace(IPV4, neutralise);
  return defused === matching ? visible : defused;
}
