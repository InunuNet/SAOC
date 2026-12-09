import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorFormField } from './VendorFormField';
import { VendorCheckboxGroupField } from './VendorCheckboxGroupField';

// Lee-Ann's source form, section 5 ("Payment & terms"), fields 29-31 -- labels verbatim from
// contracts/golden/vendor-form-ui/field-spec.golden.json (section: "payment"). The seven-page form
// splits it three ways (round 1 F4): on-site payment methods and the insurance numbers sit on
// the Compliance page, the payment reference on the review page.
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
      label="On-site payment methods you will accept from customers"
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

export function VendorPaymentReferenceField({
  state,
  onFieldChange,
  disabled,
}: VendorPaymentFieldsetProps) {
  return (
    <div className="space-y-5">
      <VendorFormField
        fieldKey="paymentReference"
        label="Stand fee payment reference / proof of payment"
        htmlType="text"
        value={state.paymentReference}
        onChange={(v) => onFieldChange('paymentReference', v)}
        disabled={disabled}
        required={false}
        maxLength={200}
      />
    </div>
  );
}
