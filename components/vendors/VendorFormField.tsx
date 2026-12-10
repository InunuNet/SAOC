// Generic labelled text/tel/email/url/number/textarea input for the vendor registration form.
// Mirrors components/tickets/TicketFormField.tsx's existing convention (label + input classes,
// focus-visible ring) rather than inventing a new one. id contract: id="vendor-register-<key>".
//
// htmlType 'tel' renders the shared PhoneField (country-code picker + number); the value is the
// normalised "+<dial><digits>" form.
//
// Opt-in accessibility props (the vendor application form uses them; VendorRegisterForm does not,
// so its labels do not change): `showRequirement` swaps the label to the shared `.nos-form-label` class and
// puts aria-required on a required input (R82: no visible suffix; the one optional field's label
// says so in its own text), `error` renders a linked inline message (aria-describedby + aria-invalid).
import { PhoneField } from '@/components/forms/PhoneField';
import { useVendorFieldError } from './VendorFieldErrorsContext';

interface VendorFormFieldProps {
  fieldKey: string;
  label: string;
  htmlType: 'text' | 'tel' | 'email' | 'url' | 'number' | 'textarea';
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  required: boolean;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  maxLength?: number;
  pattern?: string;
  autoComplete?: string;
  inputMode?: 'numeric' | 'tel' | 'email' | 'text';
  showRequirement?: boolean;
  error?: string;
  /** Optional hint line under the label; the input is aria-describedby it. */
  hint?: string;
  inputClassName?: string;
}

export const vendorFieldLabelClass = 'font-mono text-[11px] tracking-[0.16em] text-muted';
const requirementLabelClass = 'nos-form-label';
export const vendorFieldInputClass =
  'block rounded-[8px] border border-muted bg-ivory px-3.5 py-2.5 font-sans text-[15px] text-ink placeholder:text-muted outline-none transition-colors focus:border-ink/40 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60';
export const vendorFieldInputErrorClass = 'aria-invalid:border-[var(--status-error)]';
export const vendorFieldErrorClass = 'font-sans text-[14px] text-[var(--status-error)]';
export const vendorFieldHintClass = 'font-sans text-[14px] text-muted';

export function VendorFormField({
  fieldKey,
  label,
  htmlType,
  value,
  onChange,
  disabled,
  required,
  min,
  max,
  step,
  placeholder,
  maxLength,
  pattern,
  autoComplete,
  inputMode,
  showRequirement = false,
  error: errorProp,
  hint,
  inputClassName,
}: VendorFormFieldProps) {
  const error = useVendorFieldError(fieldKey, errorProp);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedIds = [hint ? hintId : null, error ? errorId : null].filter(Boolean);
  const describedBy = describedIds.length > 0 ? describedIds.join(' ') : undefined;
  const baseClass = error ? `${vendorFieldInputClass} ${vendorFieldInputErrorClass}` : vendorFieldInputClass;
  const fieldClass = `${baseClass} ${inputClassName ?? 'w-full'}`;

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={showRequirement ? requirementLabelClass : vendorFieldLabelClass}>
        {label}
      </label>
      {hint ? (
        <p id={hintId} className={vendorFieldHintClass}>
          {hint}
        </p>
      ) : null}
      {htmlType === 'tel' ? (
        <PhoneField
          id={id}
          name={fieldKey}
          value={value}
          onChange={onChange}
          disabled={disabled}
          required={required}
          maxLength={maxLength}
          inputClass={baseClass}
          invalid={Boolean(error)}
          describedBy={describedBy}
          placeholder={placeholder}
        />
      ) : htmlType === 'textarea' ? (
        <textarea
          id={id}
          name={fieldKey}
          required={required}
          aria-required={required ? true : undefined}
          rows={4}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          placeholder={placeholder}
          maxLength={maxLength}
          autoComplete={autoComplete}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={`${fieldClass} resize-y`}
        />
      ) : (
        <input
          id={id}
          name={fieldKey}
          type={htmlType}
          required={required}
          aria-required={required ? true : undefined}
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          placeholder={placeholder}
          maxLength={maxLength}
          pattern={pattern}
          autoComplete={autoComplete}
          inputMode={inputMode}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={fieldClass}
        />
      )}
      {error ? (
        <p id={errorId} className={vendorFieldErrorClass}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
