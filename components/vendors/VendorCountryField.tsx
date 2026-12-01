'use client';

import { SearchableCombobox } from '@/components/forms/SearchableCombobox';
import { COUNTRIES_DISPLAY_ORDER, filterCountries } from '@/lib/countries';
import { vendorFieldInputClass, vendorFieldLabelClass } from './VendorFormField';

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
  return (
    <SearchableCombobox
      id={`vendor-register-${fieldKey}`}
      name={fieldKey}
      label={label}
      labelClass={vendorFieldLabelClass}
      inputClass={`${vendorFieldInputClass} w-full`}
      options={COUNTRIES_DISPLAY_ORDER}
      filter={filterCountries}
      value={value}
      onChange={onChange}
      disabled={disabled}
      placeholder={placeholder}
      nouns={COUNTRY_NOUNS}
    />
  );
}
