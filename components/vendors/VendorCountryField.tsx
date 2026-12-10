'use client';

import { useState } from 'react';

import { SearchableCombobox } from '@/components/forms/SearchableCombobox';
import { COUNTRIES_DISPLAY_ORDER, filterCountries } from '@/lib/countries';
import { useVendorFieldError } from './VendorFieldErrorsContext';
import { useVendorRegisterUi } from './VendorRegisterUiContext';
import {
  vendorFieldErrorClass,
  vendorFieldInputClass,
  vendorFieldInputErrorClass,
  vendorFieldLabelClass,
} from './VendorFormField';

// "Is your business registered in South Africa?" Yes (default) / No. The searchable country list
// shows only for No. The stored value is always an exact name from lib/countries.ts or '' -- the
// server accepts nothing else. Typed text that matches no country is kept on screen with a
// message, never silently cleared. The combobox behaviour lives in
// components/forms/SearchableCombobox.tsx (shared with the phone country-code picker). id contract
// matches VendorFormField: id="vendor-register-<fieldKey>" is the country input.
interface VendorCountryFieldProps {
  fieldKey: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  placeholder?: string;
}

const COUNTRY_NOUNS = ['country', 'countries'] as const;
const SOUTH_AFRICA = 'South Africa';
export const COUNTRY_NOT_IN_LIST_MESSAGE = 'Choose a country from the list.';
const YES_NO_QUESTION = 'Is your business registered in South Africa?';
const radioLabelClass = 'flex min-h-11 items-center gap-2 font-sans text-[16px] text-ink';
const radioClass =
  'size-6 accent-primary border border-rule outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60';

/**
 * The list shown under No. South Africa is never offered: anyone registered there answers Yes, and
 * picking it from this list would unmount the combobox mid-select and let its blur write the old
 * country back. Typed "South Africa", "SA" or "RSA" matches nothing and shows the not-in-list message.
 */
export const NO_LIST_COUNTRIES: readonly string[] = COUNTRIES_DISPLAY_ORDER.filter(
  (name) => name !== SOUTH_AFRICA,
);
function filterNoListCountries(query: string): string[] {
  return filterCountries(query).filter((name) => name !== SOUTH_AFRICA);
}

export function VendorCountryField({
  fieldKey,
  label,
  value,
  onChange,
  disabled,
  placeholder,
}: VendorCountryFieldProps) {
  const serverError = useVendorFieldError(fieldKey);
  const { markOptional, onCountryUnmatchedChange, countryResetKey } = useVendorRegisterUi();
  // Yes/No is derived purely from `value`, so what is shown is always what will be sent: exactly
  // South Africa is Yes; anything else, including empty (No chosen, no country picked yet), is No.
  // A new form starts with value "South Africa" (INITIAL_STATE), so it opens on Yes.
  const otherCountry = value !== SOUTH_AFRICA;
  const [unmatched, setUnmatched] = useState<string | null>(null);
  // The form refuses to move on while the typed text matches no country, on the Address page only.
  // Every step change (Back included) changes countryResetKey: the typed text and the message go,
  // and the saved value stays ''. Adjusting state during render avoids a stale frame.
  const [seenResetKey, setSeenResetKey] = useState(countryResetKey);
  if (countryResetKey !== seenResetKey) {
    setSeenResetKey(countryResetKey);
    setUnmatched(null);
  }
  function setUnmatchedText(text: string | null) {
    setUnmatched(text);
    onCountryUnmatchedChange?.(text !== null);
    // The saved value must never claim a country the box does not show.
    if (text !== null) onChange('');
  }
  function handleComboChange(next: string) {
    if (next !== '') setUnmatchedText(null);
    onChange(next);
  }
  const error = serverError ?? (unmatched !== null ? COUNTRY_NOT_IN_LIST_MESSAGE : undefined);
  // The country is always optional, so the tag goes into the label text (the combobox takes a string).
  const shownLabel = markOptional ? `${label} (optional)` : label;
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;
  const groupId = `${id}-registered-in-sa`;

  function choose(inSouthAfrica: boolean) {
    // Yes is idempotent. No clears the country only when switching from Yes; once a country is
    // chosen or typed under No, a repeat No click (radio or label) must not wipe it.
    if (!inSouthAfrica && value !== SOUTH_AFRICA) return;
    setUnmatchedText(null);
    onChange(inSouthAfrica ? SOUTH_AFRICA : '');
  }

  const options = [
    { id: 'yes', text: 'Yes', checked: !otherCountry },
    { id: 'no', text: 'No', checked: otherCountry },
  ];
  const radios = (
    <fieldset id={groupId} className="space-y-2">
      <legend className={vendorFieldLabelClass}>{YES_NO_QUESTION}</legend>
      <div className="flex gap-6">
        {options.map((option) => (
          <label key={option.id} htmlFor={`${groupId}-${option.id}`} className={radioLabelClass}>
            <input
              id={`${groupId}-${option.id}`}
              type="radio"
              name={`${fieldKey}-registered-in-sa`}
              checked={option.checked}
              onChange={() => choose(option.id === 'yes')}
              // A click on the already-checked radio fires no change, but must still write the answer.
              onClick={() => choose(option.id === 'yes')}
              disabled={disabled}
              className={radioClass}
            />
            {option.text}
          </label>
        ))}
      </div>
    </fieldset>
  );
  if (!otherCountry) {
    return (
      <div className="space-y-1.5">
        {radios}
        {error ? (
          <p id={errorId} className={vendorFieldErrorClass}>
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {radios}
      <div className="space-y-1.5">
        <SearchableCombobox
          key={countryResetKey}
          id={id}
          name={fieldKey}
          label={shownLabel}
          labelClass={vendorFieldLabelClass}
          inputClass={`${vendorFieldInputClass} ${error ? `${vendorFieldInputErrorClass} ` : ''}w-full`}
          options={NO_LIST_COUNTRIES}
          filter={filterNoListCountries}
          value={value}
          onChange={handleComboChange}
          disabled={disabled}
          placeholder={placeholder}
          nouns={COUNTRY_NOUNS}
          invalid={Boolean(error)}
          describedBy={error ? errorId : undefined}
          onUnmatched={setUnmatchedText}
        />
        {error ? (
          <p id={errorId} className={vendorFieldErrorClass}>
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
