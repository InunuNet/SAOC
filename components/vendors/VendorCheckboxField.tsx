import type { ReactNode } from 'react';

import { useVendorFieldError } from './VendorFieldErrorsContext';
import { VendorOptionalMark } from './VendorRegisterUiContext';

// Generic single checkbox (termsAccepted). id contract: id="vendor-register-<key>" +
// <label htmlFor="vendor-register-<key>">.
interface VendorCheckboxFieldProps {
  fieldKey: string;
  label: string;
  /** Rich label (for example one containing a link); `label` stays the plain-text name. */
  labelContent?: ReactNode;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
  required: boolean;
  /** Optional linked inline message (aria-describedby + aria-invalid on the checkbox). */
  error?: string;
  /**
   * Opt-in, default off: top-align the box with the label's first line (long wrapping labels) and take the row's baseline from the label text, not the box, so a
   * list number beside the row lines up with the first line of text.
   */
  alignTop?: boolean;
  /** Opt-in: leave off the "(optional)" mark, for a tick box that is plainly a choice. */
  hideOptionalMark?: boolean;
}

const checkboxClass =
  'size-6 accent-primary rounded-sm border border-rule outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60';
const checkboxNoShrinkClass = 'shrink-0';
const errorClass = 'font-sans text-[14px] text-[var(--status-error)]';
const labelClass = 'flex min-h-11 items-center gap-2.5 font-sans text-[15px] leading-relaxed text-ink';
const labelTopClass = 'flex min-h-11 items-start gap-2.5 font-sans text-[15px] leading-relaxed text-ink';

export function VendorCheckboxField({
  fieldKey,
  label,
  labelContent,
  value,
  onChange,
  disabled,
  required,
  error: errorProp,
  alignTop = false,
  hideOptionalMark = false,
}: VendorCheckboxFieldProps) {
  const error = useVendorFieldError(fieldKey, errorProp);
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;

  const box = (
    <label htmlFor={id} className={alignTop ? labelTopClass : labelClass}>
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
        className={`${checkboxClass} ${checkboxNoShrinkClass} mt-0.5`}
      />
      <span className={alignTop ? 'self-baseline' : undefined}>
        {labelContent ?? label}
        {hideOptionalMark ? null : <VendorOptionalMark required={required} />}
      </span>
    </label>
  );

  if (!error) return box;
  return (
    <div className="space-y-1.5">
      {box}
      <p id={errorId} className={errorClass}>
        {error}
      </p>
    </div>
  );
}
