// Generic single-select radio group (boothType). id contract: outer
// <fieldset id="vendor-register-<key>"> + <legend>, each option
// <input id="vendor-register-<key>-<optionValue>">.
import type { ReactNode } from 'react';

import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorOptionalMark } from './VendorRegisterUiContext';
import { vendorSectionNoteClass } from './VendorSection';

interface VendorRadioGroupOption {
  value: string;
  label: string;
}

interface VendorRadioGroupFieldProps {
  fieldKey: string;
  label: string;
  options: VendorRadioGroupOption[];
  /** Optional content shown under an option's label, keyed by option value (e.g. a price). */
  optionDetails?: Readonly<Record<string, ReactNode>>;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  required: boolean;
  /** Explicit error sentence; wins over the registration form's error context. */
  error?: string;
  /** Optional note under the legend, in the form's note style. */
  hint?: string;
  /** Opt-in: one option per row at every width, for long option texts. */
  stacked?: boolean;
}

const legendClass = 'nos-form-label';
const optionLabelClass = 'flex min-h-11 items-start gap-2 py-2.5 font-sans text-[15px] leading-6 text-ink';
const detailLabelClass = 'flex min-h-11 flex-col gap-1 font-sans text-[15px] text-ink';
const errorClass = 'font-sans text-[14px] text-[var(--status-error)]';
const radioClass =
  'size-6 shrink-0 accent-primary border border-rule outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60';

export function VendorRadioGroupField({
  fieldKey,
  label,
  options,
  optionDetails,
  value,
  onChange,
  disabled,
  required,
  error: explicitError,
  hint,
  stacked = false,
}: VendorRadioGroupFieldProps) {
  const error = useVendorFieldError(fieldKey, explicitError);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ');

  return (
    <fieldset
      id={id}
      className="space-y-2"
      aria-required={required ? 'true' : undefined}
      aria-invalid={error ? true : undefined}
      aria-describedby={describedBy || undefined}
    >
      <legend className={legendClass}>
        {label}
        <VendorOptionalMark required={required} />
      </legend>
      {hint ? (
        <p id={hintId} className={vendorSectionNoteClass}>
          {hint}
        </p>
      ) : null}
      <div className={stacked ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-1 gap-2 sm:grid-cols-3'}>
        {options.map((option) => {
          // A stored value may be a sentence (pack-up), so the DOM id is made space-free.
          const optionId = `${id}-${option.value.replace(/[^A-Za-z0-9_-]+/g, '-')}`;
          const detail = optionDetails?.[option.value];
          const radio = (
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
          );
          return detail ? (
            <label key={option.value} htmlFor={optionId} className={detailLabelClass}>
              <span className="flex items-center gap-2">
                {radio}
                {option.label}
              </span>
              <span className="pl-8">{detail}</span>
            </label>
          ) : (
            <label key={option.value} htmlFor={optionId} className={optionLabelClass}>
              {radio}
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
