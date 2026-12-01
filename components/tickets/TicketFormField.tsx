// F2 (ticketing-pages) — labelled text input shared by name/email fields in
// TicketPurchaseForm. No hooks of its own; inherits the client boundary from its
// parent form.
import type { ReactNode } from 'react';
import { PhoneField } from '@/components/forms/PhoneField';
import { SELECT_CLASS, SelectChevron } from '@/components/forms/select-class';

// nos-ticket-day-stub F3 (Codi): the ticket forms' required-field alert, defined once here. Text and
// a 2px left border in the error colour, a leading warning sign hidden from assistive tech, no box
// outline. The day pickers (hub card and checkout) and the checkout's own error render it too.
// No fill and no vertical padding (Codi, rFE amendment 2): --bone is a grey on SAOC, so a filled alert was as heavy as its field; the
// left rule and the text alone mark the error, and the rule hugs the text.
const ALERT_CLASS =
  'flex gap-2 border-l-2 border-error bg-transparent px-4 py-0 font-sans text-[14px] text-error';
// U+FE0E asks for the text glyph, so the sign takes the error colour rather than an emoji's.
const ALERT_ICON = '\u26A0\uFE0E';

interface TicketFieldAlertProps {
  children: ReactNode;
  // The day pickers set the alert 6px below their options.
  spaced?: boolean;
  // The SAOC forms tie the alert to its field with aria-describedby.
  id?: string;
}

export function TicketFieldAlert({ children, spaced = false, id }: TicketFieldAlertProps) {
  return (
    <p id={id} role="alert" className={spaced ? `mt-1.5 ${ALERT_CLASS}` : ALERT_CLASS}>
      <span aria-hidden="true">{ALERT_ICON}</span>
      <span>{children}</span>
    </p>
  );
}

const INPUT_CLASS =
  'h-11 w-full rounded-sm border border-rule bg-ivory px-3.5 py-2.5 font-sans text-[15px] leading-5 text-ink placeholder:text-muted transition-colors focus:border-ink/40 disabled:opacity-60 aria-invalid:border-error';
const LABEL_CLASS = 'font-sans text-[14px] font-medium text-[var(--ink-700)]';

interface TicketFormFieldProps {
  id: string;
  label: string;
  type: 'text' | 'email' | 'tel' | 'password';
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  disabled: boolean;
  error?: string;
  autoComplete?: 'name' | 'email' | 'tel' | 'off' | 'current-password';
  maxLength?: number;
}

export function TicketFormField({
  id,
  label,
  type,
  value,
  onChange,
  onBlur,
  disabled,
  error,
  autoComplete,
  maxLength,
}: TicketFormFieldProps) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      <input
        id={id}
        type={type}
        autoComplete={autoComplete}
        required
        maxLength={maxLength}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        className={INPUT_CLASS}
      />
      {error ? <TicketFieldAlert id={`${id}-error`}>{error}</TicketFieldAlert> : null}
    </div>
  );
}

interface TicketSelectFieldProps {
  id: string;
  label: string;
  options: readonly string[];
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  error?: string;
  autoComplete?: 'country-name';
}

// The same label, input class and alert as TicketFormField, over a native select.
export function TicketSelectField({
  id,
  label,
  options,
  value,
  onChange,
  disabled,
  error,
  autoComplete,
}: TicketSelectFieldProps) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      <div className="relative">
      <select
        id={id}
        autoComplete={autoComplete}
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? `${id}-error` : undefined}
        className={`${INPUT_CLASS} ${SELECT_CLASS}`}
      >
        <option value="">Select…</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <SelectChevron />
      </div>
      {error ? <TicketFieldAlert id={`${id}-error`}>{error}</TicketFieldAlert> : null}
    </div>
  );
}

interface TicketPhoneFieldProps {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  error?: string;
  maxLength?: number;
}

// The same label, input class and alert as TicketFormField, over the shared phone field.
export function TicketPhoneField({
  id,
  label,
  value,
  onChange,
  disabled,
  error,
  maxLength,
}: TicketPhoneFieldProps) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className={LABEL_CLASS}>
        {label}
      </label>
      <PhoneField
        id={id}
        name={id}
        value={value}
        onChange={onChange}
        disabled={disabled}
        required
        maxLength={maxLength}
        inputClass={INPUT_CLASS}
        invalid={Boolean(error)}
        describedBy={error ? `${id}-error` : undefined}
      />
      {error ? <TicketFieldAlert id={`${id}-error`}>{error}</TicketFieldAlert> : null}
    </div>
  );
}
