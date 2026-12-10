import {
  isFoodRetailer,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorFormField } from './VendorFormField';
import { VendorCheckboxGroupField } from './VendorCheckboxGroupField';
import { VendorPermitFieldset } from './VendorPermitFieldset';

// Step 4 ("Documents & terms"): permits and food documents, moved unchanged from
// VendorCategoryFieldset.tsx, then the insurance numbers and payment reference.
interface VendorDocumentsFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

// M2 F14/F19 (vendor-gated-registration-flow) -- the 6-item Food Vendor certification
// checklist, labels verbatim from the 26 Aug source doc's "FOOD VENDORS" section. See the M2
// golden README's "Food certification: checklist, not blanket attestation".
const FOOD_VENDOR_CERTIFICATION_OPTIONS = [
  { value: 'mobile-coa', label: 'Mobile certificate of acceptability' },
  { value: 'perishable-foodstuff-licence', label: 'Perishable Foodstuff Licence' },
  { value: 'hawker-informal-trading-permit', label: 'Hawker/Informal Trading Permit' },
  { value: 'mobile-gas-compliance-certificate', label: 'Mobile gas certificate of compliance' },
  { value: 'fire-safety-compliance', label: 'Fire safety compliance' },
  { value: 'vehicle-fitness-certificate', label: 'Certificate of fitness for vehicles' },
];

export function VendorDocumentsFieldset({
  state,
  onFieldChange,
  disabled,
}: VendorDocumentsFieldsetProps) {
  return (
    <div className="space-y-5">
      <VendorPermitFieldset state={state} onFieldChange={onFieldChange} disabled={disabled} />
      {isFoodRetailer(state) ? (
        <VendorFormField
          fieldKey="foodHandlingCertificateNumber"
          label="Food handling / health certificate number (food retailers only)"
          htmlType="text"
          value={state.foodHandlingCertificateNumber}
          onChange={(v) => onFieldChange('foodHandlingCertificateNumber', v)}
          disabled={disabled}
          required={false}
          placeholder="Certificate reference number"
          maxLength={100}
        />
      ) : null}
      {isFoodRetailer(state) ? (
        <VendorFormField
          fieldKey="foodHealthTradingDocumentation"
          label="Food health / trading documentation (food retailers only)"
          htmlType="textarea"
          value={state.foodHealthTradingDocumentation}
          onChange={(v) => onFieldChange('foodHealthTradingDocumentation', v)}
          disabled={disabled}
          required={false}
          maxLength={500}
        />
      ) : null}
      {isFoodRetailer(state) ? (
        <VendorCheckboxGroupField
          fieldKey="foodVendorCertifications"
          label="I hereby certify that as a food vendor I have the following certifications"
          options={FOOD_VENDOR_CERTIFICATION_OPTIONS}
          value={state.foodVendorCertifications}
          onChange={(v) => onFieldChange('foodVendorCertifications', v)}
          disabled={disabled}
          required={false}
        />
      ) : null}
    </div>
  );
}
