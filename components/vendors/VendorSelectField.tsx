import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorOptionalMark } from './VendorRegisterUiContext';
import {
  vendorFieldErrorClass,
  vendorFieldInputClass,
  vendorFieldHintClass,
  vendorFieldInputErrorClass,
  vendorFieldLabelClass,
} from './VendorFormField';

// Labelled native <select> for the vendor registration form, with a placeholder option that has
// the empty value. id contract matches VendorFormField: id="vendor-register-<fieldKey>".
interface VendorSelectFieldProps {
  fieldKey: string;
  label: string;
  placeholder: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  /** Optional hint line under the label; the select is aria-describedby it. */
  hint?: string;
  autoComplete?: string;
  required?: boolean;
}

export function VendorSelectField({
  fieldKey,
  label,
  placeholder,
  options,
  value,
  onChange,
  disabled,
  hint,
  autoComplete,
  required = false,
}: VendorSelectFieldProps) {
  const error = useVendorFieldError(fieldKey);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ');
  const fieldClass = error
    ? `${vendorFieldInputClass} ${vendorFieldInputErrorClass} w-full`
    : `${vendorFieldInputClass} w-full`;

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={vendorFieldLabelClass}>
        {label}
        <VendorOptionalMark required={required} />
      </label>
      {hint ? (
        <p id={hintId} className={vendorFieldHintClass}>
          {hint}
        </p>
      ) : null}
      <select
        id={id}
        name={fieldKey}
        autoComplete={autoComplete}
        required={required}
        aria-required={required ? true : undefined}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        className={fieldClass}
      >
        <option value="">{placeholder}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {error ? (
        <p id={errorId} className={vendorFieldErrorClass}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
