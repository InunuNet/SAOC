// The vendor bio rules, shared by the form (client) and the server validator so the two can
// never disagree. Pure: no server-only imports, safe to ship to the browser.

export const BIO_MIN_WORDS = 150;
export const BIO_MAX_WORDS = 200;

// The textarea's maxLength and the server's cap are this one number. 200 words of ordinary
// prose run to about 900-1400 characters, so 2000 leaves room without allowing an essay.
export const BIO_MAX_CHARACTERS = 2000;

/** A word is a maximal run of non-whitespace characters. An empty or blank bio has 0 words. */
export function countBioWords(value: string): number {
  const trimmed = value.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
}

/** True when a non-empty bio is inside the 150-200 word bounds. */
export function isBioWordCountInBounds(value: string): boolean {
  const words = countBioWords(value);
  return words >= BIO_MIN_WORDS && words <= BIO_MAX_WORDS;
}

/** The server's existing error text for an out-of-bounds bio (unchanged wording). */
export const BIO_WORD_COUNT_ERROR = `bio must be between ${BIO_MIN_WORDS} and ${BIO_MAX_WORDS} words`;
