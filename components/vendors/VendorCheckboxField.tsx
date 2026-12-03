// Generic single checkbox (termsAccepted). id contract: id="vendor-register-<key>" +
// <label htmlFor="vendor-register-<key>">.
import { useVendorFieldError } from './VendorFieldErrorsContext';

interface VendorCheckboxFieldProps {
  fieldKey: string;
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
  required: boolean;
}

const checkboxClass =
  'size-6 shrink-0 rounded-sm border border-rule outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60';
const errorClass = 'font-sans text-[14px] text-[var(--status-error)]';
const labelClass = 'flex min-h-11 items-center gap-2.5 font-sans text-[15px] leading-relaxed text-ink';

export function VendorCheckboxField({
  fieldKey,
  label,
  value,
  onChange,
  disabled,
  required,
}: VendorCheckboxFieldProps) {
  const error = useVendorFieldError(fieldKey);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={labelClass}>
        <input
          id={id}
          type="checkbox"
          name={fieldKey}
          required={required}
          checked={value}
          onChange={(e) => onChange(e.target.checked)}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className={`${checkboxClass} mt-0.5`}
        />
        <span>
          {label}
        </span>
      </label>
      {error ? (
        <p id={errorId} className={errorClass}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
