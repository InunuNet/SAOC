'use client';

import { useState } from 'react';

import {
  DEFAULT_DIAL_CODE,
  DEFAULT_DIAL_LABEL,
  DIAL_OPTION_LABELS,
  composePhone,
  dialCodeForLabel,
  dialLabelForCode,
  filterDialOptions,
  interpretTyped,
  splitPhone,
} from '@/lib/phone';
import { SearchableCombobox } from './SearchableCombobox';

// One phone field for every form: a searchable country-code picker beside the number input. The
// value handed to onChange is always the normalised "+<dial><national digits>" (or '' when no
// digit is typed). The caller renders the visible label and points it at `id`; the picker's own
// screen-reader label is "Country code". A stored value that is not in "+..." form (a record
// saved before this field existed) shows in the number box under the default code.
interface PhoneFieldProps {
  id: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  required?: boolean;
  maxLength?: number;
  inputClass: string;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
}

const DEFAULT_MAX_LENGTH = 30;
const COUNTRY_CODE_SUFFIX = / \(\+\d+\)$/;
const NUMBER_CHARACTERS = /[^\d\s().+-]/g;
const PICKER_LIST_CLASS =
  'absolute left-0 z-20 mt-1 max-h-60 w-72 max-w-[calc(100vw-2rem)] overflow-auto rounded-[8px] border border-muted bg-ivory py-1';

function dialOf(label: string): string {
  return dialCodeForLabel(label) ?? DEFAULT_DIAL_CODE;
}

export function PhoneField({
  id,
  name,
  value,
  onChange,
  disabled,
  required = false,
  maxLength = DEFAULT_MAX_LENGTH,
  inputClass,
  invalid = false,
  describedBy,
  placeholder,
}: PhoneFieldProps) {
  const [dialLabel, setDialLabel] = useState(() => {
    const split = splitPhone(value);
    return split === null ? DEFAULT_DIAL_LABEL : dialLabelForCode(split.dial);
  });
  const [national, setNational] = useState(() => splitPhone(value)?.national ?? value);
  const [seenValue, setSeenValue] = useState(value);

  // Re-sync when the parent changes the value (a reset, or a stored draft) rather than us.
  if (value !== seenValue) {
    setSeenValue(value);
    const split = splitPhone(value);
    if (split !== null) {
      setDialLabel((current) => (dialOf(current) === split.dial ? current : dialLabelForCode(split.dial)));
      setNational(split.national);
    } else {
      setNational(value);
    }
  }

  function emit(dial: string, nextNational: string) {
    const next = composePhone(dial, nextNational);
    setSeenValue(next);
    onChange(next);
  }

  function handleDialChange(label: string) {
    if (label === '') return;
    setDialLabel(label);
    emit(dialOf(label), national);
  }

  function handleNumberChange(raw: string) {
    const text = raw.replace(NUMBER_CHARACTERS, '');
    const parsed = interpretTyped(text, dialOf(dialLabel));
    if (parsed.unknownCode !== null) {
      // An unassigned code is kept as typed, never swapped for the picker's: the invalid value
      // makes the field's own validation error show.
      setNational(text);
      setSeenValue(parsed.unknownCode);
      onChange(parsed.unknownCode);
      return;
    }
    if (parsed.dial !== dialOf(dialLabel)) setDialLabel(dialLabelForCode(parsed.dial));
    setNational(parsed.national);
    emit(parsed.dial, parsed.national);
  }

  // The caller's input class is written for a full-width field; this row sizes its own widths.
  const fieldClass = inputClass.replace(/(^|\s)w-full(?=\s|$)/g, ' ').trim();
  return (
    <div className="flex gap-2">
      <SearchableCombobox
        id={`${id}-country-code`}
        name={`${name}CountryCode`}
        ariaLabel={`Country code: ${dialLabel.replace(COUNTRY_CODE_SUFFIX, '')} +${dialOf(dialLabel)}`}
        closedDisplay={(label) => `+${dialOf(label)}`}
        inputClass={`${fieldClass} w-full`}
        options={DIAL_OPTION_LABELS}
        filter={filterDialOptions}
        value={dialLabel}
        onChange={handleDialChange}
        disabled={disabled}
        invalid={invalid}
        nouns={['country code', 'country codes']}
        wrapperClass="relative w-24 shrink-0"
        listClass={PICKER_LIST_CLASS}
      />
      <input
        id={id}
        name={name}
        type="tel"
        autoComplete="tel-national"
        inputMode="tel"
        required={required}
        aria-required={required ? true : undefined}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        value={national}
        maxLength={maxLength}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => handleNumberChange(e.target.value)}
        className={`${fieldClass} min-w-0 flex-1`}
      />
    </div>
  );
}
