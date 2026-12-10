import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { setupSlotLabel, setupSlotsForDay, VENDOR_SETUP_DAYS } from '@/lib/vendor-setup-slots';
import { useVendorFieldError } from './VendorFieldErrorsContext';
import { vendorFieldErrorClass } from './VendorFormField';
import { VendorOptionalMark } from './VendorRegisterUiContext';
import { VendorSelectField } from './VendorSelectField';

// Round 1 F5 -- preferred set-up day and 1-hour slot. The slots are big tap-target chips (a radio
// group) that follow the chosen day, are disabled until a day is chosen, and a slot the new day
// does not offer is cleared on change.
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
      <VendorSetupSlotChips
        slots={slotOptions}
        value={state.setupSlot}
        onChange={(slot) => onFieldChange('setupSlot', slot)}
        disabled={disabled || state.setupDay === ''}
      />
    </div>
  );
}

interface VendorSetupSlotChipsProps {
  slots: ReadonlyArray<{ value: string; label: string }>;
  value: string;
  onChange: (slot: string) => void;
  disabled: boolean;
}

const chipClass =
  'flex min-h-12 min-w-28 cursor-pointer items-center justify-center border border-rule px-4 font-sans text-[16px] text-ink peer-checked:border-primary peer-checked:bg-primary peer-checked:text-parchment peer-focus-visible:outline-2 peer-focus-visible:outline-solid peer-focus-visible:outline-primary peer-focus-visible:outline-offset-[3px] peer-disabled:cursor-not-allowed peer-disabled:opacity-60';

// Radio semantics: one fieldset, one legend, a native radio per hour that is visually the chip.
function VendorSetupSlotChips({ slots, value, onChange, disabled }: VendorSetupSlotChipsProps) {
  const error = useVendorFieldError('setupSlot');
  const id = 'vendor-register-setupSlot';
  const errorId = `${id}-error`;
  return (
    <fieldset
      id={id}
      className="space-y-2"
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? errorId : undefined}
    >
      <legend className="nos-form-label">
        Preferred set-up time slot
        <VendorOptionalMark required={false} />
      </legend>
      {slots.length === 0 ? (
        <p className="font-sans text-[16px] text-muted">Choose a day first.</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {slots.map((slot) => (
            <div key={slot.value} className="relative">
              <input
                id={`${id}-${slot.value}`}
                type="radio"
                name="setupSlot"
                value={slot.value}
                checked={value === slot.value}
                onChange={() => onChange(slot.value)}
                disabled={disabled}
                className="peer sr-only"
              />
              <label htmlFor={`${id}-${slot.value}`} className={chipClass}>
                {slot.label}
              </label>
            </div>
          ))}
        </div>
      )}
      {error ? (
        <p id={errorId} className={vendorFieldErrorClass}>
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
