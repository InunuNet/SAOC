'use client';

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

// Searchable country dropdown. The stored value is always an exact name from lib/countries.ts or
// '' -- the server accepts nothing else. The combobox behaviour lives in
// components/forms/SearchableCombobox.tsx (shared with the phone country-code picker); field
// chrome reuses VendorFormField's classes. id contract matches VendorFormField:
// id="vendor-register-<fieldKey>".
interface VendorCountryFieldProps {
  fieldKey: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  placeholder?: string;
}

const COUNTRY_NOUNS = ['country', 'countries'] as const;

export function VendorCountryField({
  fieldKey,
  label,
  value,
  onChange,
  disabled,
  placeholder,
}: VendorCountryFieldProps) {
  const error = useVendorFieldError(fieldKey);
  const { markOptional } = useVendorRegisterUi();
  // The country is always optional, so the tag goes into the label text (the combobox takes a string).
  const shownLabel = markOptional ? `${label} (optional)` : label;
  const id = `vendor-register-${fieldKey}`;
  const errorId = `${id}-error`;
  const combobox = (
    <SearchableCombobox
      id={id}
      name={fieldKey}
      label={shownLabel}
      labelClass={vendorFieldLabelClass}
      inputClass={`${vendorFieldInputClass} ${error ? `${vendorFieldInputErrorClass} ` : ''}w-full`}
      options={COUNTRIES_DISPLAY_ORDER}
      filter={filterCountries}
      value={value}
      onChange={onChange}
      disabled={disabled}
      placeholder={placeholder}
      nouns={COUNTRY_NOUNS}
      invalid={Boolean(error)}
      describedBy={error ? errorId : undefined}
    />
  );
  if (!error) return combobox;
  return (
    <div className="space-y-1.5">
      {combobox}
      <p id={errorId} className={vendorFieldErrorClass}>
        {error}
      </p>
    </div>
  );
}
