import {
  SOUTH_AFRICAN_PROVINCES,
  VENDOR_ADDRESS_PART_MAX_LENGTHS,
  vendorAddressPartFieldKey,
  type VendorAddressParts,
  type VendorAddressPartKey,
  type VendorAddressPrefix,
} from '@/lib/vendor-address';
import { VendorFormField, vendorFieldLabelClass } from './VendorFormField';
import { VendorSelectField } from './VendorSelectField';

// One address as a fieldset of standard fields, each with its own autocomplete token. The
// "section-physical" / "section-postal" prefix tells Chrome these are two different addresses, so
// it fills each from one saved address instead of copying one over the other.
const SECTION: Readonly<Record<VendorAddressPrefix, string>> = {
  physicalAddress: 'section-physical',
  postalAddress: 'section-postal',
};

const PROVINCE_OPTIONS = SOUTH_AFRICAN_PROVINCES.map((name) => ({ value: name, label: name }));

interface VendorAddressFieldsProps {
  prefix: VendorAddressPrefix;
  /** The group's heading, shown as the fieldset legend. */
  legend: string;
  /** Label of the street line (the postal address also takes a PO box). */
  streetLabel: string;
  value: VendorAddressParts;
  onChange: (next: VendorAddressParts) => void;
  disabled: boolean;
  /** Required marks apply to the physical address only. */
  required: boolean;
  inSouthAfrica: boolean;
}

export function VendorAddressFields({
  prefix,
  legend,
  streetLabel,
  value,
  onChange,
  disabled,
  required,
  inSouthAfrica,
}: VendorAddressFieldsProps) {
  const token = (field: string) => `${SECTION[prefix]} ${field}`;
  const key = (part: VendorAddressPartKey) => vendorAddressPartFieldKey(prefix, part);
  const set = (part: VendorAddressPartKey) => (next: string) => onChange({ ...value, [part]: next });
  const max = VENDOR_ADDRESS_PART_MAX_LENGTHS;

  return (
    <fieldset id={`vendor-register-${prefix}Parts`} className="space-y-4">
      <legend className={vendorFieldLabelClass}>{legend}</legend>
      <VendorFormField
        fieldKey={key('street')}
        label={streetLabel}
        htmlType="text"
        value={value.street}
        onChange={set('street')}
        disabled={disabled}
        required={required}
        maxLength={max.street}
        autoComplete={token('address-line1')}
      />
      <VendorFormField
        fieldKey={key('line2')}
        label="Complex, building or unit"
        htmlType="text"
        value={value.line2}
        onChange={set('line2')}
        disabled={disabled}
        required={false}
        maxLength={max.line2}
        autoComplete={token('address-line2')}
      />
      <VendorFormField
        fieldKey={key('suburb')}
        label="Suburb"
        htmlType="text"
        value={value.suburb}
        onChange={set('suburb')}
        disabled={disabled}
        required={false}
        maxLength={max.suburb}
        autoComplete={token('address-level3')}
      />
      <VendorFormField
        fieldKey={key('city')}
        label="City or town"
        htmlType="text"
        value={value.city}
        onChange={set('city')}
        disabled={disabled}
        required={required}
        maxLength={max.city}
        autoComplete={token('address-level2')}
      />
      {inSouthAfrica ? (
        <VendorSelectField
          fieldKey={key('province')}
          label="Province"
          placeholder="Choose a province"
          options={PROVINCE_OPTIONS}
          value={value.province}
          onChange={set('province')}
          disabled={disabled}
          autoComplete={token('address-level1')}
        />
      ) : (
        <VendorFormField
          fieldKey={key('province')}
          label="Province or state"
          htmlType="text"
          value={value.province}
          onChange={set('province')}
          disabled={disabled}
          required={false}
          maxLength={max.province}
          autoComplete={token('address-level1')}
        />
      )}
      <VendorFormField
        fieldKey={key('postalCode')}
        label="Postal code"
        htmlType="text"
        value={value.postalCode}
        onChange={set('postalCode')}
        disabled={disabled}
        required={required && inSouthAfrica}
        maxLength={inSouthAfrica ? 4 : max.postalCode}
        inputMode={inSouthAfrica ? 'numeric' : 'text'}
        autoComplete={token('postal-code')}
        inputClassName="w-40"
      />
    </fieldset>
  );
}
