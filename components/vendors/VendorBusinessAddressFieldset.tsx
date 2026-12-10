import {
  isPostalAddressFieldApplicable,
  isVatNumberFieldApplicable,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorBooleanRadioField } from './VendorBooleanRadioField';
import { VendorCheckboxField } from './VendorCheckboxField';
import { VendorCountryField } from './VendorCountryField';
import { VendorFormField } from './VendorFormField';

// VAT fields (business page) and registration-country/address fields (address page), extracted out of VendorBusinessIdentityFieldset.tsx
// to keep both components under this project's 150-line-per-component convention (see
// .claude/rules/coding.md). The VAT fields render at the end of
// VendorBusinessIdentityFieldset; the address fields have their own page.
interface VendorBusinessAddressFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

const VAT_REGISTERED_OPTIONS = [
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

export function VendorVatFields({
  state,
  onFieldChange,
  disabled,
}: VendorBusinessAddressFieldsetProps) {
  return (
    <>
      <VendorBooleanRadioField
        fieldKey="vatRegistered"
        label="VAT Vendor"
        options={VAT_REGISTERED_OPTIONS}
        value={state.vatRegistered}
        onChange={(v) => onFieldChange('vatRegistered', v)}
        disabled={disabled}
        required={false}
      />
      {isVatNumberFieldApplicable(state) ? (
        <VendorFormField
          fieldKey="vatNumber"
          label="VAT number"
          htmlType="text"
          value={state.vatNumber}
          onChange={(v) => onFieldChange('vatNumber', v)}
          disabled={disabled}
          required={false}
          placeholder="e.g. 4123456789"
          maxLength={50}
        />
      ) : null}
    </>
  );
}

export function VendorBusinessAddressFieldset({
  state,
  onFieldChange,
  disabled,
}: VendorBusinessAddressFieldsetProps) {
  return (
    <>
      <VendorCountryField
        fieldKey="countryOfBusinessRegistration"
        label="Which country is your business registered in?"
        value={state.countryOfBusinessRegistration}
        onChange={(v) => onFieldChange('countryOfBusinessRegistration', v)}
        disabled={disabled}
      />
      <VendorFormField
        fieldKey="physicalAddress"
        label="Physical business address"
        htmlType="textarea"
        value={state.physicalAddress}
        onChange={(v) => onFieldChange('physicalAddress', v)}
        disabled={disabled}
        required
        maxLength={500}
      />

      <VendorCheckboxField
        fieldKey="postalAddressSameAsPhysical"
        label="Postal address same as physical address"
        value={state.postalAddressSameAsPhysical}
        onChange={(v) => onFieldChange('postalAddressSameAsPhysical', v)}
        disabled={disabled}
        required={false}
      />
      {isPostalAddressFieldApplicable(state) ? (
        <VendorFormField
          fieldKey="postalAddress"
          label="Postal address"
          htmlType="textarea"
          value={state.postalAddress}
          onChange={(v) => onFieldChange('postalAddress', v)}
          disabled={disabled}
          required={false}
          maxLength={500}
        />
      ) : null}
    </>
  );
}
