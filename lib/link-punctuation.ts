/**
 * Look-alike punctuation canonicaliser shared by the email and PDF neutralisers (security M1).
 *
 * Mail clients, IDNA (UTS #46) and PDF viewers fold many Unicode characters to the ASCII
 * punctuation that makes a link: a small full stop, a fullwidth colon, a one-dot leader. Guessing
 * those characters one review round at a time never ends, so the table is generated: every code
 * point whose NFKC fold is exactly one link-relevant ASCII mark is mapped to that mark. Real
 * names do not contain these characters, so letters and accents print exactly as typed.
 */

/** ASCII marks a link, address or percent-escape is built from. */
export const LINK_ASCII_PUNCTUATION = '.:/@\\%?#&=+_~-';
/**
 * UTS #46 label separator that NFKC leaves alone (the other two, U+FF0E and U+FF61, fold to it or
 * to an ASCII dot): IDNA treats it as a dot, so it joins the table together with what folds to it.
 */
const IDEOGRAPHIC_FULL_STOP = '\u3002';
const MAX_CODE_POINT = 0x10ffff;
const FIRST_NON_ASCII = 0x80;
const FIRST_SURROGATE = 0xd800;
const LAST_SURROGATE = 0xdfff;
const HEX_RADIX = 16;

interface PunctuationTable {
  readonly map: ReadonlyMap<string, string>;
  readonly pattern: RegExp;
}

let cached: PunctuationTable | null = null;

function buildTable(): PunctuationTable {
  const map = new Map<string, string>();
  for (let codePoint = FIRST_NON_ASCII; codePoint <= MAX_CODE_POINT; codePoint += 1) {
    if (codePoint >= FIRST_SURROGATE && codePoint <= LAST_SURROGATE) continue;
    const char = String.fromCodePoint(codePoint);
    const folded = char.normalize('NFKC');
    if (folded.length === 1 && LINK_ASCII_PUNCTUATION.includes(folded)) map.set(char, folded);
    else if (folded === IDEOGRAPHIC_FULL_STOP || char === IDEOGRAPHIC_FULL_STOP) map.set(char, '.');
  }
  const members = [...map.keys()]
    .map((char) => `\\u{${(char.codePointAt(0) ?? 0).toString(HEX_RADIX)}}`)
    .join('');
  return { map, pattern: new RegExp(`[${members}]`, 'gu') };
}

function table(): PunctuationTable {
  if (cached === null) cached = buildTable();
  return cached;
}

/** Every look-alike character mapped to the ASCII mark it folds to (generated, never hand-listed). */
export function linkPunctuationTable(): ReadonlyMap<string, string> {
  return table().map;
}

/** Replaces each look-alike link punctuation character with its ASCII mark, always. */
export function canonicaliseLinkPunctuation(text: string): string {
  const { map, pattern } = table();
  return text.replace(pattern, (char) => map.get(char) ?? char);
}
