import type { ReactNode } from 'react';

import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import type { VendorOrderSummary } from '@/lib/vendor-order-summary';
import { VENDOR_REGISTER_STEPS, type VendorRegisterStepId } from '@/lib/vendor-register-steps';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { VendorBoothFieldset } from './VendorBoothFieldset';
import { VendorCategoryFieldset } from './VendorCategoryFieldset';
import { VendorCheckboxField } from './VendorCheckboxField';
import { VendorContactFieldset } from './VendorContactFieldset';
import { VendorContactsFieldset } from './VendorContactsFieldset';
import { VendorDeclarationFieldset } from './VendorDeclarationFieldset';
import { VendorDocumentsFieldset } from './VendorDocumentsFieldset';
import { VendorMarketingFieldset } from './VendorMarketingFieldset';
import { VendorOrderSummaryFull } from './VendorOrderSummary';
import { VendorPaymentFieldset, VendorPaymentMethodsField } from './VendorPaymentFieldset';
import { VendorStorageFieldset } from './VendorStorageFieldset';
import { VendorWasteFieldset } from './VendorWasteFieldset';

// The four step panels of the vendor registration form. All four stay mounted so a field keeps
// its state and its DOM id while another step is showing; the others are `hidden`.
const TERMS_LINK_HREF = '/national-show/vendors/terms';
const STAND_CONFIRMATION_NOTE =
  'Stand spaces are confirmed only once this registration form has been received and the payment has reflected in the bank account.';

interface VendorRegisterStepPanelsProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
  standPrices?: VendorStandPriceQuote[] | null;
  summary: VendorOrderSummary;
  currentIndex: number;
  /** The error banner for the current step, or null. Rendered at the top of that step's panel. */
  banner: ReactNode;
}

function TermsCheckbox({
  state,
  onFieldChange,
  disabled,
}: Pick<VendorRegisterStepPanelsProps, 'state' | 'onFieldChange' | 'disabled'>) {
  return (
    <VendorCheckboxField
      fieldKey="termsAccepted"
      label="I agree to the Terms and Conditions"
      labelContent={
        <>
          I agree to the{' '}
          <a
            href={TERMS_LINK_HREF}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Terms and Conditions (opens in a new tab)"
            className="underline underline-offset-4 text-primary-800 whitespace-nowrap after:ml-1 after:inline-block after:no-underline after:content-['↗']"
          >
            Terms and Conditions
          </a>
        </>
      }
      value={state.termsAccepted}
      onChange={(v) => onFieldChange('termsAccepted', v)}
      disabled={disabled}
      required
    />
  );
}

function stepContent(id: VendorRegisterStepId, p: VendorRegisterStepPanelsProps): ReactNode {
  const common = { state: p.state, onFieldChange: p.onFieldChange, disabled: p.disabled };
  switch (id) {
    case 'business':
      return (
        <>
          <VendorContactFieldset {...common} />
          <VendorCategoryFieldset {...common} />
          <VendorMarketingFieldset {...common} />
          <VendorPaymentMethodsField {...common} />
        </>
      );
    case 'contacts':
      return <VendorContactsFieldset {...common} />;
    case 'stand':
      return (
        <>
          <VendorBoothFieldset {...common} standPrices={p.standPrices} />
          <VendorStorageFieldset {...common} />
          <VendorWasteFieldset {...common} />
        </>
      );
    case 'terms':
      return (
        <>
          <VendorDocumentsFieldset {...common} />
          <VendorPaymentFieldset {...common} />
          <VendorDeclarationFieldset {...common} />
          <VendorOrderSummaryFull summary={p.summary} />
          <p className="font-sans text-[13px] leading-relaxed text-ink/70">
            {STAND_CONFIRMATION_NOTE}
          </p>
          <TermsCheckbox {...common} />
        </>
      );
  }
}

export function VendorRegisterStepPanels(props: VendorRegisterStepPanelsProps) {
  return (
    <>
      {VENDOR_REGISTER_STEPS.map((step, index) => (
        <section
          key={step.id}
          id={`vendor-register-step-${step.id}`}
          aria-labelledby={`vendor-register-step-${step.id}-heading`}
          hidden={index !== props.currentIndex}
          className="space-y-8"
        >
          <h2
            id={`vendor-register-step-${step.id}-heading`}
            tabIndex={-1}
            className="font-serif font-normal text-[24px] text-ink outline-none"
          >
            {step.title}
          </h2>
          {index === props.currentIndex ? props.banner : null}
          {stepContent(step.id, props)}
        </section>
      ))}
    </>
  );
}
