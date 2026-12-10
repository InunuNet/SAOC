// The one place that says how many tables and chairs fit on a stand of each size. Pure and
// client-safe: the registration form's drop-downs, the form and server validators, and the
// stand-payment charge all read these numbers. Brad, 11 Dec 2026: tables single 2, double 3,
// triple 4; chairs single 6, double 9, triple 12. Chairs are capped by stand size, not by the
// number of tables ordered.
//
// Relative imports only: the check scripts load this module outside Next.js alias resolution.

export type VendorStandSizeWord = 'single' | 'double' | 'triple';

export interface VendorStandExtrasCaps {
  tables: number;
  chairs: number;
}

export const VENDOR_STAND_EXTRAS_CAPS: Readonly<Record<VendorStandSizeWord, VendorStandExtrasCaps>> = {
  single: { tables: 2, chairs: 6 },
  double: { tables: 3, chairs: 9 },
  triple: { tables: 4, chairs: 12 },
};

/** Records with no stored stand size, and a form with no size chosen yet, use the Triple caps. */
export const VENDOR_SIZELESS_EXTRAS_CAPS: VendorStandExtrasCaps = VENDOR_STAND_EXTRAS_CAPS.triple;

export type VendorExtraKind = 'tables' | 'chairs';

const SIZE_WORD_BY_COUNT: Readonly<Record<number, VendorStandSizeWord>> = {
  1: 'single',
  2: 'double',
  3: 'triple',
};

/** A size word from a stored word or a stand count (1, 2, 3); null for anything else. */
export function standSizeWord(value: unknown): VendorStandSizeWord | null {
  if (value === 'single' || value === 'double' || value === 'triple') return value;
  if (typeof value === 'number') return SIZE_WORD_BY_COUNT[value] ?? null;
  return null;
}

/** The caps for a size, or the Triple caps when the size is unknown. */
export function vendorExtrasCapsFor(size: unknown): VendorStandExtrasCaps {
  const word = standSizeWord(size);
  return word === null ? VENDOR_SIZELESS_EXTRAS_CAPS : VENDOR_STAND_EXTRAS_CAPS[word];
}

export function vendorExtraCap(size: unknown, kind: VendorExtraKind): number {
  return vendorExtrasCapsFor(size)[kind];
}

/** Hint under a drop-down, e.g. "Up to 2 on a single stand". Null when no size is chosen. */
export function vendorExtraCapHint(size: unknown, kind: VendorExtraKind): string | null {
  const word = standSizeWord(size);
  return word === null ? null : `Up to ${VENDOR_STAND_EXTRAS_CAPS[word][kind]} on a ${word} stand`;
}

/** The sentence beside the field, e.g. "A single stand has room for up to 2 tables." */
export function vendorExtraOverCapSentence(
  word: VendorStandSizeWord,
  kind: VendorExtraKind,
): string {
  return `A ${word} stand has room for up to ${VENDOR_STAND_EXTRAS_CAPS[word][kind]} ${kind}.`;
}

/**
 * The raw validator message for a count over its cap. Its prefix, "<field> exceeds the stand
 * limit", is what callers match; the bracket carries the size so the sentence can be rebuilt.
 */
export function vendorExtraOverCapMessage(
  field: 'tableCount' | 'chairCount',
  word: VendorStandSizeWord,
): string {
  return `${field} exceeds the stand limit [${word}]`;
}

const OVER_CAP_MARKER = /^(tableCount|chairCount) exceeds the stand limit \[(single|double|triple)\]/;

/** The plain sentence for a raw message from vendorExtraOverCapMessage, or null. */
export function vendorExtraOverCapSentenceFor(rawMessage: string): string | null {
  const found = OVER_CAP_MARKER.exec(rawMessage);
  if (found === null) return null;
  const kind: VendorExtraKind = found[1] === 'tableCount' ? 'tables' : 'chairs';
  return vendorExtraOverCapSentence(found[2] as VendorStandSizeWord, kind); // regex limits it
}

/**
 * The over-cap message for a count, or null when it fits (or no size is known: the sizeless caps
 * only apply to a count the size cannot explain, so they are judged by `capCountError`).
 */
export function capCountError(
  field: 'tableCount' | 'chairCount',
  count: number,
  size: unknown,
): string | null {
  const kind: VendorExtraKind = field === 'tableCount' ? 'tables' : 'chairs';
  const word = standSizeWord(size);
  if (count <= vendorExtraCap(size, kind)) return null;
  return vendorExtraOverCapMessage(field, word ?? 'triple');
}
