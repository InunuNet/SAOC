import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { setupSlotLabel, setupSlotsForDay, VENDOR_SETUP_DAYS } from '@/lib/vendor-setup-slots';
import { VendorSelectField } from './VendorSelectField';

// Round 1 F5 -- preferred set-up day and 1-hour slot. The slot list follows the chosen day, is
// disabled until a day is chosen, and a slot the new day does not offer is cleared on change.
interface VendorSetupSlotFieldsProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

const DAY_OPTIONS = VENDOR_SETUP_DAYS.map((day) => ({ value: day.value, label: day.label }));

export function VendorSetupSlotFields({
  state,
  onFieldChange,
  disabled,
}: VendorSetupSlotFieldsProps) {
  const slots = setupSlotsForDay(state.setupDay);
  const slotOptions = slots.map((slot) => ({ value: slot, label: setupSlotLabel(slot) }));

  function handleDayChange(day: string) {
    onFieldChange('setupDay', day);
    if (state.setupSlot !== '' && !setupSlotsForDay(day).includes(state.setupSlot)) {
      onFieldChange('setupSlot', '');
    }
  }

  return (
    <div className="space-y-5">
      <VendorSelectField
        fieldKey="setupDay"
        label="Preferred set-up day"
        placeholder="Select a day"
        options={DAY_OPTIONS}
        value={state.setupDay}
        onChange={handleDayChange}
        disabled={disabled}
      />
      <VendorSelectField
        fieldKey="setupSlot"
        label="Preferred set-up time slot"
        placeholder="Select a time slot"
        options={slotOptions}
        value={state.setupSlot}
        onChange={(slot) => onFieldChange('setupSlot', slot)}
        disabled={disabled || state.setupDay === ''}
      />
    </div>
  );
}
