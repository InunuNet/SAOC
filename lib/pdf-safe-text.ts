/**
 * Neutraliser for visitor-typed text drawn on a ticket PDF (security M1).
 *
 * The PDF is attached to a genuine SAOC-signed email, and PDF viewers turn typed links and
 * addresses into clickable ones. This module changes only text that looks like a link or an
 * address, and only with plain characters that every font on the ticket (the embedded Karla and
 * Fraunces, and the standard fallback) can draw: a middle dot for a full stop, the word "at" for
 * the at sign, a space inside "://". An ordinary name ("St. John", "Dr.Smith", "Mr.Ng",
 * "Tom.Ford", "Ph.D.", "José") prints exactly as typed.
 *
 * What is neutralised, because it is what viewers make clickable: a "://" or any "scheme:" word
 * (http, https, javascript, data, mailto, ftp, file, tel, sms), "www." anywhere (PDFium and pdf.js
 * find it with no word boundary, so "Joewww.evil.com" counts), every at sign with the dots that
 * follow it, and an IPv4 address with or without a port. No real name contains "www." or "@".
 * Link-like text is found anywhere in the string, not only as a whole word, so punctuation
 * around it cannot hide it.
 *
 * Detection runs on a matching copy: default-ignorable characters (soft hyphen, zero-width, variation
 * selectors, bidi controls, fillers) are removed, then the text is NFKC-normalised so fullwidth
 * letters, fullwidth colon and slash and the like fold to ASCII. When the copy holds no link form
 * the name is printed as typed, with only the default-ignorables removed (they do not print, but a
 * text extractor would see through them). When it does, the normalised copy is neutralised.
 * The copy is also percent-decoded (%40, %2E, repeated up to three times, never throwing on a
 * bad sequence), so "mailto:a%40evil%2Ecom" is found. A matched http, https, ftp, file, mailto
 * or javascript scheme word has its colon broken ("mailto: bob at evil·example"), so no live
 * "scheme:" survives; tel, sms and data are left as typed ("Tel:082", "Data: x").
 *
 * Accepted scope: a bare dotted domain such as "evil.com" or "evil.ｃｏｍ" (no scheme, no www.,
 * no at sign, not an IP) is left as typed. Telling it from a real name ("Mnr.Bosch", "Rose.Gold",
 * "Dr.Kim", "Tom.Ford") needs the whole top-level-domain list, which changes too many real names,
 * and no PDF viewer makes a bare domain clickable.
 */

import { canonicaliseLinkPunctuation } from './link-punctuation';

const MIDDLE_DOT = '·';
const FIRST_SUPPLEMENTARY = 0x10000;

const DEFAULT_IGNORABLES = /\p{Default_Ignorable_Code_Point}/gu;
/** A lone surrogate half: it cannot be encoded, so it is replaced rather than passed on. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const REPLACEMENT_CHAR = '\uFFFD';

/** Look-alike dots and at signs are canonicalised to ASCII before any detector runs. */
const DOT_CLASS = String.raw`.`;
const AT_CLASS = String.raw`@`;
/** Characters that can continue a host or path once a link has started. */
const RUN = String.raw`[\p{L}\p{N}\-_~/?#%&=+:${DOT_CLASS}${AT_CLASS}]`;
const SCHEME_WORDS = 'https?|javascript|data|mailto|ftp|file|tel|sms';

/** Every at sign, with any local part before it and any dotted host after it. */
const EMAIL = new RegExp(
  `[\\p{L}\\p{N}_%+.-]*[${AT_CLASS}][\\p{L}\\p{N}_-]*(?:[${DOT_CLASS}][\\p{L}\\p{N}_-]+)*`,
  'gu',
);
/** The scheme-word lookbehind is ASCII-only on purpose: pdf.js's \\b is, so "émailto:" links. */
const SCHEME_OR_WWW = new RegExp(
  `(?:[\\p{L}\\p{N}+.-]*://|(?<![A-Za-z0-9])(?:${SCHEME_WORDS}):|[wWｗＷ]{3}[${DOT_CLASS}])${RUN}*`,
  'giu',
);
/** Schemes a viewer (or an email client opening the PDF) turns into a live link at the colon. */
const LINK_SCHEME_COLON = /(?<![A-Za-z0-9])(https?|javascript|mailto|ftp|file):(?! )/gi;
const SCHEME_COLON_PROBE = /(?<![A-Za-z0-9])(?:https?|javascript|mailto|ftp|file):(?! )/i;
const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi;
const PERCENT_PROBE = /%[0-9a-f]{2}/i;
const MAX_PERCENT_DECODES = 10;
const MAX_SELF_CHECK_PASSES = 3;
const DOT_CLASS_RUN = `[${DOT_CLASS}]+`;
/**
 * A maximal run of digit groups joined by one or more dots, with no limit on group length. When it
 * holds four or more groups every dot in the whole run is defused, so a doubled dot, a four-digit
 * group or a long run cannot leave a clickable address behind. Shorter runs ("3.0", "1.2.3") print as typed.
 */
const DOTTED_RUN_SOURCE = String.raw`\d+(?:${DOT_CLASS_RUN}\d+){3,}`;
const DOTTED_RUN = new RegExp(DOTTED_RUN_SOURCE, 'gu');
/**
 * Backstop patterns, tested on the final output. PDF_JS_LINK follows the autolinker in pdf.js
 * (src/core/autolinker.js): `\b` is ASCII-only there, a link starts at https://, mailto: or www., or is
 * an address with an at sign. IPV4_ANY has no lookbehind, so it matches inside any longer digit run.
 */
const PDF_JS_LINK =
  /\b(?:https?:\/\/|mailto:|www\.)\S+|\b[^\s@<>()[\]{}]+@[^\s<>()[\]{}]+(?:\.[^\s<>()[\]{}\p{P}]+)+/u;
const IPV4_ANY = /\d+(?:\.\d+){3,}/;
const FULL_STOP_LIKE = new RegExp(`[${DOT_CLASS}]`, 'gu');
const AT_LIKE = new RegExp(`[${AT_CLASS}]`, 'gu');
const LINK_FORM_PROBE = new RegExp(
  `[${AT_CLASS}]|://|[wWｗＷ]{3}[${DOT_CLASS}]|${DOTTED_RUN_SOURCE}`,
  'u',
);

function neutralise(span: string): string {
  return span
    .replace(/:\/\//g, ': //')
    .replace(AT_LIKE, ' at ')
    .replace(FULL_STOP_LIKE, MIDDLE_DOT);
}

function decodeRun(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    return run.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
}

/** Decodes %XX runs until stable; `capped` is true when the cap was hit with more to decode. */
function percentDecode(
  text: string,
  fold: (value: string) => string,
): { text: string; capped: boolean } {
  let current = text;
  for (let pass = 0; pass < MAX_PERCENT_DECODES; pass += 1) {
    let next = current
      .replace(PERCENT_RUN, decodeRun)
      .replace(DEFAULT_IGNORABLES, '');
    next = fold(next);
    if (next === current) return { text: current, capped: false };
    current = next;
  }
  return { text: current, capped: PERCENT_PROBE.test(current) };
}

/** NFKC applied per character, and only below U+10000: what pdf.js's getNormalizeWithNFKC does. */
function bmpOnlyFold(text: string): string {
  return Array.from(text, (char) =>
    (char.codePointAt(0) ?? 0) < FIRST_SUPPLEMENTARY ? char.normalize('NFKC') : char,
  ).join('');
}

function fullFold(text: string): string {
  return text.normalize('NFKC');
}

/** The final-output test: pdf.js's pattern or an IPv4 run, on the text, its full NFKC fold and its BMP-only fold. */
function backstopHit(text: string): boolean {
  return [text, fullFold(text), bmpOnlyFold(text)].some(
    (t) => PDF_JS_LINK.test(t) || IPV4_ANY.test(t),
  );
}

function hasLinkForm(text: string): boolean {
  return LINK_FORM_PROBE.test(text) || SCHEME_COLON_PROBE.test(text) || backstopHit(text);
}

function defuse(text: string): string {
  return text
    .replace(EMAIL, neutralise)
    .replace(SCHEME_OR_WWW, neutralise)
    .replace(DOTTED_RUN, neutralise)
    .replace(LINK_SCHEME_COLON, '$1: ');
}

/** Last resort when the backstop still matches: break every dot, at sign and colon of the folded text. */
function breakEverything(text: string): string {
  return neutralise(text.normalize('NFKC')).replace(/:(?! )/g, ': ');
}

/** Defuses `start`, re-checks the result (capped), then proves it against the backstop. Never throws. */
function settle(start: string, capped: boolean): string {
  let defused = defuse(start);
  if (capped) {
    defused = defused.replace(/%/g, '% ').replace(/:/g, ': ');
  }
  for (let pass = 0; pass < MAX_SELF_CHECK_PASSES; pass += 1) {
    const check = percentDecode(fullFold(defused), fullFold).text;
    if (!hasLinkForm(check)) break;
    defused = defuse(check);
  }
  return backstopHit(defused) ? breakEverything(defused) : defused;
}

const MAX_FORM_PASSES = 4;

/**
 * Defuses the first of the three detection forms (full NFKC, BMP-only NFKC, printed), folded forms first so the output is drawable, that holds a
 * link, or returns the text unchanged when none does.
 */
function defuseOneForm(current: string): string {
  const forms: Array<{ start: string; capped: boolean }> = [];
  for (const fold of [fullFold, bmpOnlyFold]) {
    const decoded = percentDecode(fold(current), fold);
    forms.push({ start: fold(decoded.text), capped: decoded.capped });
  }
  forms.push({ start: current, capped: false });
  for (const form of forms) {
    const out = settle(form.start, form.capped);
    if (out !== form.start) return out.replace(DEFAULT_IGNORABLES, '');
  }
  return current;
}

/**
 * Text safe to draw on the ticket PDF: links and addresses defused, everything else untouched.
 * Look-alike link punctuation is canonicalised to ASCII first, always. Detection then runs on
 * three forms: the printed text (an ASCII-only word boundary), the full NFKC fold, and the
 * BMP-only fold pdf.js applies. A link found in any is defused, and the result is re-checked on all
 * three until stable.
 */
export function pdfSafeText(raw: string): string {
  let current = canonicaliseLinkPunctuation(
    raw.replace(LONE_SURROGATE, REPLACEMENT_CHAR).replace(DEFAULT_IGNORABLES, ''),
  );
  for (let pass = 0; pass < MAX_FORM_PASSES; pass += 1) {
    const next = defuseOneForm(current);
    if (next === current) return current;
    current = canonicaliseLinkPunctuation(next);
  }
  return hasLinkForm(current) ? breakEverything(current) : current;
}
