// Generic multi-select checkbox group (vendorCategory, paymentMethodsAccepted). id contract:
// outer <fieldset id="vendor-register-<key>"> + <legend>, each option
// <input id="vendor-register-<key>-<optionValue>"> with its own <label htmlFor>.
//
// The legend uses the shared `.nos-form-label` class. `error` renders a linked inline message. A
// fieldset takes no required-state ARIA attribute, so an optional group's legend says "(optional)"
// inside the 7-page registration form (VendorRegisterUiContext).
import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorOptionalMark } from './VendorRegisterUiContext';

interface VendorCheckboxGroupOption {
  value: string;
  label: string;
}

interface VendorCheckboxGroupFieldProps {
  fieldKey: string;
  label: string;
  options: VendorCheckboxGroupOption[];
  value: string[];
  onChange: (value: string[]) => void;
  disabled: boolean;
  required: boolean;
  error?: string;
}

const legendClass = 'nos-form-label';
const optionLabelClass = 'flex min-h-11 items-center gap-2 font-sans text-[15px] text-ink';
// Native control (exempt from WCAG 1.4.11); the label row keeps a 44px hit area.
const checkboxClass =
  'size-6 shrink-0 accent-primary outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60';
const errorClass = 'font-sans text-[14px] text-[var(--status-error)]';

export function VendorCheckboxGroupField({
  fieldKey,
  label,
  options,
  value,
  onChange,
  disabled,
  required,
  error: errorProp,
}: VendorCheckboxGroupFieldProps) {
  const error = useVendorFieldError(fieldKey, errorProp);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;

  function toggle(optionValue: string, checked: boolean) {
    if (checked) {
      onChange([...value, optionValue]);
    } else {
      onChange(value.filter((entry) => entry !== optionValue));
    }
  }

  return (
    <fieldset
      id={id}
      className="space-y-2"
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? errorId : undefined}
    >
      <legend className={legendClass}>
        {label}
        <VendorOptionalMark required={required} />
      </legend>
      <div className="grid auto-rows-fr grid-cols-1 gap-2 sm:grid-cols-2">
        {options.map((option) => {
          const optionId = `${id}-${option.value}`;
          return (
            <label key={option.value} htmlFor={optionId} className={optionLabelClass}>
              <input
                id={optionId}
                type="checkbox"
                name={fieldKey}
                value={option.value}
                checked={value.includes(option.value)}
                onChange={(e) => toggle(option.value, e.target.checked)}
                disabled={disabled}
                className={checkboxClass}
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
