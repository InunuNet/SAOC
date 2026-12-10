import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorOptionalMark } from './VendorRegisterUiContext';
import {
  vendorFieldErrorClass,
  vendorFieldInputClass,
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
}

export function VendorSelectField({
  fieldKey,
  label,
  placeholder,
  options,
  value,
  onChange,
  disabled,
}: VendorSelectFieldProps) {
  const error = useVendorFieldError(fieldKey);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;
  const fieldClass = error
    ? `${vendorFieldInputClass} ${vendorFieldInputErrorClass} w-full`
    : `${vendorFieldInputClass} w-full`;

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={vendorFieldLabelClass}>
        {label}
        <VendorOptionalMark required={false} />
      </label>
      <select
        id={id}
        name={fieldKey}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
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
