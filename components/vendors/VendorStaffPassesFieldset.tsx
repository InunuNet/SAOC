import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { STAFF_COUNT_MAX, STAFF_COUNT_MIN } from '@/lib/vendor-staff-count';
import { VendorFormField } from './VendorFormField';

// One number, "How many staff?", 1 to 10 (Brad, 11 Dec 2026), replacing the earlier per-day
// table. Lee-Ann's entry-pass paragraph (STAFF_PASSES_NOTE) renders directly above it, as the
// section note. The five per-day keys stay readable on old records only.
interface VendorStaffPassesFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

export function VendorStaffPassesFieldset({
  state,
  onFieldChange,
  disabled,
}: VendorStaffPassesFieldsetProps) {
  return (
    <VendorFormField
      fieldKey="staffCount"
      label="How many staff?"
      htmlType="number"
      inputMode="numeric"
      min={STAFF_COUNT_MIN}
      max={STAFF_COUNT_MAX}
      step={1}
      value={state.staffCount}
      onChange={(v) => onFieldChange('staffCount', v)}
      disabled={disabled}
      required
      inputClassName="w-28"
    />
  );
}
