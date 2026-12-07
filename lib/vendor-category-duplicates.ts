/**
 * Names the entries of a vendorCategory array that repeat, or -- when the array is simply longer
 * than the category list allows without repeating -- the entries beyond the first of each kind.
 * Used to report the refusal with the existing "contains invalid value(s)" wording.
 */
export function duplicateSummary(values: readonly unknown[]): string {
  const seen = new Set<unknown>();
  const repeated = new Set<string>();
  for (const entry of values) {
    if (seen.has(entry)) {
      repeated.add(String(entry));
    }
    seen.add(entry);
  }
  return [...repeated].join(', ');
}
