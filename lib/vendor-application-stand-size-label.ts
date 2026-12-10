import { VENDOR_STAND_BOOTH_SIZE_LABELS } from './vendor-stand-pricing';

const SHORT_LABELS: Readonly<Record<number, string>> = {
  1: 'Single',
  2: 'Double',
  3: 'Triple',
};

function asCount(count: unknown): number | null {
  return typeof count === 'number' && Number.isInteger(count) ? count : null;
}

/**
 * Admin label for an application's stored `indicativeBoothCount` (1, 2 or 3), e.g.
 * '2 Stands (Double) – 5m x 3m'. A stored value outside the set (legacy or hand-edited data)
 * is shown as its plain number rather than hidden.
 */
export function vendorApplicationStandSizeLabel(count: unknown): string {
  const n = asCount(count);
  if (n === null) return typeof count === 'number' ? String(count) : '';
  const labels: Readonly<Record<number, string>> = VENDOR_STAND_BOOTH_SIZE_LABELS;
  return labels[n] ?? String(n);
}

/** Compact label for the narrow review-table column: 'Single', 'Double', 'Triple'. */
export function vendorApplicationStandSizeShortLabel(count: unknown): string {
  const n = asCount(count);
  if (n === null) return typeof count === 'number' ? String(count) : '';
  return SHORT_LABELS[n] ?? String(n);
}
