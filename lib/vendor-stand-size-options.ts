// One definition of the three stand-size choices, shared by the application form (stored as the
// number 1..3) and the registration form (stored as single/double/triple) so the labels cannot
// drift. Dependency-free: plain-node checks import it directly.
import type { VendorStandBoothSizeValue } from './vendor-stand-booth-sizes';

export interface VendorStandSizeOption {
  /** Registration form value. */
  value: 'single' | 'double' | 'triple';
  /** Number of stand spaces; the application form's stored value. */
  count: VendorStandBoothSizeValue;
  label: string;
}

export const VENDOR_STAND_SIZE_OPTIONS: readonly VendorStandSizeOption[] = [
  { value: 'single', count: 1, label: '1 Single Stand — 2.5m x 3m' },
  { value: 'double', count: 2, label: '2 Stands (Double) — 5m x 3m' },
  { value: 'triple', count: 3, label: '3 Stands (Triple) — 7m x 3m' },
];

/** Registration-form radio options (value single/double/triple). */
export const VENDOR_REGISTER_STAND_SIZE_RADIO_OPTIONS = VENDOR_STAND_SIZE_OPTIONS.map(
  ({ value, label }) => ({ value, label }),
);

/** Application-form radio options (value '1' | '2' | '3', posted as a number). */
export const VENDOR_APPLY_STAND_SIZE_RADIO_OPTIONS = VENDOR_STAND_SIZE_OPTIONS.map(
  ({ count, label }) => ({ value: String(count), label }),
);
