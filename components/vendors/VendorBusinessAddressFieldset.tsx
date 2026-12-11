import {
  isPostalAddressFieldApplicable,
  isVatNumberFieldApplicable,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { isVendorInSouthAfrica } from '@/lib/vendor-address';
import { VendorAddressFields } from './VendorAddressFields';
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
  const inSouthAfrica = isVendorInSouthAfrica(state.countryOfBusinessRegistration);
  return (
    <>
      <VendorCountryField
        fieldKey="countryOfBusinessRegistration"
        label="Which country is your business registered in?"
        value={state.countryOfBusinessRegistration}
        onChange={(v) => onFieldChange('countryOfBusinessRegistration', v)}
        disabled={disabled}
      />
      <VendorAddressFields
        prefix="physicalAddress"
        legend="Physical business address"
        streetLabel="Street address"
        value={state.physicalAddressParts}
        onChange={(next) => onFieldChange('physicalAddressParts', next)}
        disabled={disabled}
        required
        inSouthAfrica={inSouthAfrica}
      />

      <VendorCheckboxField
        fieldKey="postalAddressSameAsPhysical"
        label="Postal address same as physical address"
        value={state.postalAddressSameAsPhysical}
        onChange={(v) => onFieldChange('postalAddressSameAsPhysical', v)}
        disabled={disabled}
        required={false}
        hideOptionalMark
      />
      {isPostalAddressFieldApplicable(state) ? (
        <VendorAddressFields
          prefix="postalAddress"
          legend="Postal address"
          streetLabel="Street address or PO box"
          value={state.postalAddressParts}
          onChange={(next) => onFieldChange('postalAddressParts', next)}
          disabled={disabled}
          required={false}
          inSouthAfrica={inSouthAfrica}
        />
      ) : null}
    </>
  );
}
