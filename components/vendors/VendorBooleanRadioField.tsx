// Generic Yes/No radio pair (powerRequired, waterRequired). Value is the controlled-input
// string '' | 'true' | 'false' -- coercion to a real boolean happens only in
// buildVendorRegistrationPayload(). id contract: outer <fieldset id="vendor-register-<key>">
// + <legend>, each option <input id="vendor-register-<key>-<optionValue>">.
import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorOptionalMark } from './VendorRegisterUiContext';

interface VendorBooleanRadioOption {
  value: string;
  label: string;
}

interface VendorBooleanRadioFieldProps {
  fieldKey: string;
  label: string;
  options: VendorBooleanRadioOption[];
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  required: boolean;
  /** Optional linked inline message (aria-describedby + aria-invalid on the fieldset). */
  error?: string;
}

const legendClass = 'nos-form-label';
const optionLabelClass = 'flex min-h-11 items-center gap-2 font-sans text-[15px] text-ink';
const errorClass = 'font-sans text-[14px] text-[var(--status-error)]';
const radioClass =
  'size-6 accent-primary border border-rule outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60';

export function VendorBooleanRadioField({
  fieldKey,
  label,
  options,
  value,
  onChange,
  disabled,
  required,
  error: errorProp,
}: VendorBooleanRadioFieldProps) {
  const error = useVendorFieldError(fieldKey, errorProp);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;

  return (
    <fieldset
      id={id}
      className="space-y-2"
      aria-required={required ? 'true' : undefined}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? errorId : undefined}
    >
      <legend className={legendClass}>
        {label}
        <VendorOptionalMark required={required} />
      </legend>
      <div className="flex gap-6">
        {options.map((option) => {
          const optionId = `${id}-${option.value}`;
          return (
            <label key={option.value} htmlFor={optionId} className={optionLabelClass}>
              <input
                id={optionId}
                type="radio"
                name={fieldKey}
                value={option.value}
                checked={value === option.value}
                onChange={() => onChange(option.value)}
                disabled={disabled}
                className={radioClass}
              />
              {option.label}
            </label>
          );
        })}
      </div>
      {error ? (
        <p id={errorId} className={errorClass}>
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
