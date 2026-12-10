import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorFormField } from './VendorFormField';
import { VendorCheckboxGroupField } from './VendorCheckboxGroupField';

// Lee-Ann's source form, section 5 ("Payment & terms"), fields 29-31 -- labels verbatim from
// contracts/golden/vendor-form-ui/field-spec.golden.json (section: "payment"). The seven-page form
// puts the on-site payment methods and the insurance numbers on the Compliance page. The stand
// fee payment reference is no longer asked on the form (10 Dec usability redesign): the stand is
// paid online afterwards. The server still accepts the field.
interface VendorPaymentFieldsetProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

const PAYMENT_METHOD_OPTIONS = [
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Card' },
  { value: 'eft', label: 'EFT / Instant payment' },
  { value: 'not-applicable', label: 'Not applicable' },
];

export function VendorPaymentMethodsField({
  state,
  onFieldChange,
  disabled,
}: VendorPaymentFieldsetProps) {
  return (
    <VendorCheckboxGroupField
      fieldKey="paymentMethodsAccepted"
      label="Which payment methods will you accept from visitors at your stand?"
      options={PAYMENT_METHOD_OPTIONS}
      value={state.paymentMethodsAccepted}
      onChange={(v) => onFieldChange('paymentMethodsAccepted', v)}
      disabled={disabled}
      required={false}
    />
  );
}

export function VendorInsuranceFields({ state, onFieldChange, disabled }: VendorPaymentFieldsetProps) {
  return (
    <div className="space-y-5">
      <VendorFormField
        fieldKey="publicLiabilityInsurancePolicyNumber"
        label="Public liability insurance policy number"
        htmlType="text"
        value={state.publicLiabilityInsurancePolicyNumber}
        onChange={(v) => onFieldChange('publicLiabilityInsurancePolicyNumber', v)}
        disabled={disabled}
        required={false}
        maxLength={100}
      />
      <VendorFormField
        fieldKey="productLiabilityInsurancePolicyNumber"
        label="Product liability insurance policy number"
        htmlType="text"
        value={state.productLiabilityInsurancePolicyNumber}
        onChange={(v) => onFieldChange('productLiabilityInsurancePolicyNumber', v)}
        disabled={disabled}
        required={false}
        maxLength={100}
      />
    </div>
  );
}
