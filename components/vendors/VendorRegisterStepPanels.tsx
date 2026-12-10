import type { ReactNode } from 'react';

import {
  isFoodRetailer,
  isGasEquipmentApplicable,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import type { VendorOrderSummary } from '@/lib/vendor-order-summary';
import { VENDOR_REGISTER_STEPS, type VendorRegisterStepId } from '@/lib/vendor-register-steps';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { VendorAgreementIntro } from './VendorAgreementIntro';
import { VendorBoothFieldset, VendorVehicleFields } from './VendorBoothFieldset';
import { VendorBoothPositionFieldset, VendorTablesChairsFields } from './VendorBoothPositionFieldset';
import { VendorBoothUtilitiesFieldset } from './VendorBoothUtilitiesFieldset';
import { VendorCategoryFieldset } from './VendorCategoryFieldset';
import { VendorCheckboxField } from './VendorCheckboxField';
import { VendorContactFieldset } from './VendorContactFieldset';
import { VendorContactsFieldset } from './VendorContactsFieldset';
import { VendorDeclarationList, VendorSignatureBlock } from './VendorDeclarationFieldset';
import { VendorDocumentsFieldset } from './VendorDocumentsFieldset';
import { VendorGasEquipmentTable } from './VendorGasEquipmentTable';
import { VendorMarketingFieldset } from './VendorMarketingFieldset';
import { VendorOnlinePresenceFieldset } from './VendorOnlinePresenceFieldset';
import { VendorOrderSummaryFull } from './VendorOrderSummary';
import {
  VendorInsuranceFields,
  VendorPaymentMethodsField,
} from './VendorPaymentFieldset';
import { VendorSection } from './VendorSection';
import { VendorCheckAnswers } from './VendorCheckAnswers';
import { VendorStaffPassesFieldset } from './VendorStaffPassesFieldset';
import { VendorStorageFieldset } from './VendorStorageFieldset';
import { VENDOR_TERMS_HEADING_ID, VendorTermsFieldset } from './VendorTermsFieldset';
import { VendorWasteFieldset } from './VendorWasteFieldset';

// The seven step panels of the vendor registration form. All seven stay mounted so a field keeps
// its state and its DOM id while another page is showing; the others are `hidden`. Each section
// opens with Lee-Ann's note as its first element (round 1 F4, copy-blocks.golden.json).
const TERMS_LINK_HREF = '/national-show/vendors/terms';

const STAND_REQUIREMENTS_NOTE =
  'Please note that you may make a note of any special requirements and requests that you may have regarding your stand, however it may not be possible to make these arrangements. The committee will endeavour to meet your requests but it cannot be guaranteed. Final stand allocation is made by the Show Organising Committee and is subject to availability and operational requirements.';
const TABLES_CHAIRS_NOTES = [
  'Please note that the stand does not automatically come with tables and chairs. If you require us to provide you with these please indicate this below.',
  'These will be provided at an additional charge of R400 per table and R80 per chair for 5 days (Wednesday to Sunday).',
];
const ELECTRICITY_NOTE =
  'Important: All electrical equipment, cables, plugs and connections must comply with applicable South African electrical safety requirements and venue requirements. Vendors may be required to provide suitable extension cords and distribution equipment.';
const STAFF_PASSES_NOTE =
  'All staff will receive an entry pass for each day that they are working. ID will be required for entry to ensure that only the staff use these passes.';
const VEHICLES_NOTES = [
  'Vendors can request a setup day and time but final allocation will only be done a week before the event. All vehicles and trailers need to be removed to the allocated parking area immediately after your delivery slot time lapses.',
  'Setup days will be Tuesday 9am to 4pm, Wednesday 9am to 4pm and Thursday 9am to 12pm. Slots will be allocated by hour so that every vendor will have access to the delivery bay and that vehicles will not obstruct entrances for health and safety precautions.',
];
const MARKETING_NOTE =
  'Permission to Use Marketing Material is required if you would like us to advertise your company on our website and social media.';
const WASTE_NOTE =
  "Vendors are responsible for maintaining clean and safe stands throughout the event and for complying with the organiser's waste and recycling procedures.";
const CUSTOMER_PAYMENTS_NOTE =
  'Please note that you are responsible for collecting payments for all goods sold at your stand. You may make use of cash, card, EFT / instant payment or any other method.';
const INSURANCE_NOTES = [
  "Please note that the organiser's of the National Show will have public liability insurance to cover visitors to the show on a limited basis. Please ensure that you have your own Liability Insurance for any potential issues that may arise at your own stand or with your products.",
  'The Show Organizing Committee may require vendors to provide proof of appropriate insurance cover depending on the nature of their business and activities.',
];
const GAS_NOTES = [
  'Copies of applicable certificates or safety documentation must be supplied where required. No gas, open-flame or heat-producing equipment may be brought onto the premises unless this form has been completed in full and all certificates are displayed as required.',
  'All food waste, including oil, must be removed from the premises by the vendor and may not be disposed of onsite in any manner. Vendors must comply with all applicable food safety, hygiene, municipal and venue requirements.',
];
const CONFIRMATION_NOTE =
  'Stand spaces are confirmed only once this registration form has been received and the payment has reflected in the bank account.';

interface VendorRegisterStepPanelsProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
  standPrices?: VendorStandPriceQuote[] | null;
  summary: VendorOrderSummary;
  currentIndex: number;
  /** Goes to a page by index; the Change links in Check your answers use it. */
  onGoToStep: (stepIndex: number) => void;
  /** The error banner for the current step, or null. Rendered at the top of that step's panel. */
  banner: ReactNode;
}

type CommonProps = Pick<VendorRegisterStepPanelsProps, 'state' | 'onFieldChange' | 'disabled'>;

function TermsCheckbox({ state, onFieldChange, disabled }: CommonProps) {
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

function BusinessPanel(common: CommonProps) {
  return (
    <>
      <VendorAgreementIntro />
      <VendorSection heading="Vendor & business details">
        <VendorContactFieldset {...common} />
      </VendorSection>
      <VendorSection heading="Vendor category & products">
        <VendorCategoryFieldset {...common} />
      </VendorSection>
    </>
  );
}

function StandPanel(
  p: CommonProps & { standPrices?: VendorStandPriceQuote[] | null; summary: VendorOrderSummary },
) {
  const common = { state: p.state, onFieldChange: p.onFieldChange, disabled: p.disabled };
  return (
    <>
      <VendorSection heading="Stand requirements" notes={[STAND_REQUIREMENTS_NOTE]}>
        <VendorBoothFieldset {...common} standPrices={p.standPrices} />
        <VendorBoothPositionFieldset {...common} />
      </VendorSection>
      <VendorSection heading="Tables, chairs & display equipment" notes={TABLES_CHAIRS_NOTES}>
        <VendorTablesChairsFields {...common} />
      </VendorSection>
      <VendorOrderSummaryFull summary={p.summary} />
      <VendorSection heading="Electricity & water" notes={[ELECTRICITY_NOTE]}>
        <VendorBoothUtilitiesFieldset {...common} />
      </VendorSection>
    </>
  );
}

function LogisticsPanel(common: CommonProps) {
  return (
    <>
      <VendorSection heading="Staff & exhibitor passes" notes={[STAFF_PASSES_NOTE]}>
        <VendorStaffPassesFieldset {...common} />
      </VendorSection>
      <VendorSection heading="Vehicles, delivery & loading" notes={VEHICLES_NOTES}>
        <VendorVehicleFields {...common} />
      </VendorSection>
      <VendorSection heading="Storage & security">
        <VendorStorageFieldset {...common} />
      </VendorSection>
    </>
  );
}

function MarketingPanel(common: CommonProps) {
  return (
    <>
      <VendorSection heading="Marketing & programme listing" notes={[MARKETING_NOTE]}>
        <VendorMarketingFieldset {...common} />
      </VendorSection>
      <VendorSection heading="Online presence">
        <VendorOnlinePresenceFieldset {...common} />
      </VendorSection>
    </>
  );
}

function CompliancePanel(common: CommonProps) {
  return (
    <>
      <VendorSection heading="Waste, cleaning and environmental impacts" notes={[WASTE_NOTE]}>
        <VendorWasteFieldset {...common} />
      </VendorSection>
      <VendorSection heading="Customer payment methods" notes={[CUSTOMER_PAYMENTS_NOTE]}>
        <VendorPaymentMethodsField {...common} />
      </VendorSection>
      <VendorSection heading="Insurance" notes={INSURANCE_NOTES}>
        <VendorInsuranceFields {...common} />
      </VendorSection>
      {isFoodRetailer(common.state) ? (
        <VendorSection heading="Food vendors">
          <VendorDocumentsFieldset {...common} />
        </VendorSection>
      ) : null}
      {isGasEquipmentApplicable() ? (
        <VendorSection heading="Gas and oil cooking & heat-producing equipment" notes={GAS_NOTES}>
          <VendorGasEquipmentTable
            value={common.state.gasEquipmentEntries}
            onChange={(rows) => common.onFieldChange('gasEquipmentEntries', rows)}
            disabled={common.disabled}
          />
        </VendorSection>
      ) : null}
    </>
  );
}

function ReviewPanel(
  p: CommonProps & { summary: VendorOrderSummary; onGoToStep: (stepIndex: number) => void },
) {
  const common = { state: p.state, onFieldChange: p.onFieldChange, disabled: p.disabled };
  return (
    <>
      <VendorCheckAnswers state={p.state} onChange={p.onGoToStep} disabled={p.disabled} />
      <VendorSection heading="Confirmation of booking" notes={[CONFIRMATION_NOTE]} />
      <VendorSection heading="Vendor declaration">
        <VendorDeclarationList />
      </VendorSection>
      <VendorSection heading="Terms and conditions" headingId={VENDOR_TERMS_HEADING_ID}>
        <VendorTermsFieldset />
      </VendorSection>
      <TermsCheckbox {...common} />
      <VendorSection heading="Vendor / Authorised Representative">
        <VendorSignatureBlock {...common} />
      </VendorSection>
      <VendorOrderSummaryFull summary={p.summary} />
    </>
  );
}

function stepContent(id: VendorRegisterStepId, p: VendorRegisterStepPanelsProps): ReactNode {
  const common = { state: p.state, onFieldChange: p.onFieldChange, disabled: p.disabled };
  switch (id) {
    case 'business':
      return <BusinessPanel {...common} />;
    case 'contacts':
      return <VendorContactsFieldset {...common} />;
    case 'stand':
      return <StandPanel {...common} standPrices={p.standPrices} summary={p.summary} />;
    case 'logistics':
      return <LogisticsPanel {...common} />;
    case 'marketing':
      return <MarketingPanel {...common} />;
    case 'compliance':
      return <CompliancePanel {...common} />;
    case 'review':
      return <ReviewPanel {...common} summary={p.summary} onGoToStep={p.onGoToStep} />;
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
          {step.id === 'review' ? null : (
            <p className="font-sans text-[16px] text-ink">
              Questions marked (optional) can be left blank.
            </p>
          )}
          {index === props.currentIndex ? props.banner : null}
          {stepContent(step.id, props)}
        </section>
      ))}
    </>
  );
}
