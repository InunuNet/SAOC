import type { ReactNode } from 'react';

import {
  bringsGas,
  isFoodRetailer,
  isGasEquipmentApplicable,
  type VendorRegisterFieldChangeHandler,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import type { VendorOrderSummary } from '@/lib/vendor-order-summary';
import { STAND_SIZE_DISPLAY_LABELS } from '@/lib/vendor-stand-paid-size';
import { VENDOR_REGISTER_STEPS, type VendorRegisterStepId } from '@/lib/vendor-register-steps';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { VendorAgreementIntro } from './VendorAgreementIntro';
import { GAS_QUESTION } from '@/lib/vendor-gas-answer';
import { VendorBooleanRadioField } from './VendorBooleanRadioField';
import { VendorBoothFieldset, VendorVehicleFields } from './VendorBoothFieldset';
import { VendorBoothPositionFieldset, VendorTablesChairsFields } from './VendorBoothPositionFieldset';
import { VendorBusinessAddressFieldset } from './VendorBusinessAddressFieldset';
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

// The step panels of the vendor registration form. All of them stay mounted so a field keeps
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

const EDIT_LOCKED_NOTE =
  'These cannot be changed here. Please contact Lee-Ann if they need to change.';

/** Read-only answers the vendor cannot change after registering (correction mode). */
function LockedAnswers({ heading, rows }: { heading: string; rows: Array<[string, string]> }) {
  return (
    <VendorSection heading={heading} notes={[EDIT_LOCKED_NOTE]}>
      <dl className="space-y-2 font-sans text-[16px] text-ink">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="font-semibold">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </VendorSection>
  );
}

function gasAnswerText(state: VendorRegisterFormState): string {
  if (state.bringsGasEquipment === 'true') {
    const count = state.gasEquipmentEntries.length;
    return count === 1 ? 'Yes, 1 item listed' : `Yes, ${count} items listed`;
  }
  return state.bringsGasEquipment === 'false' ? 'No' : 'Not answered';
}

interface VendorRegisterStepPanelsProps {
  /** Correction mode: stand size, tables, chairs and gas equipment show read-only, no prices. */
  editMode?: boolean;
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

const START_HELPER_LINES = [
  'The form has 11 short steps (12 if you sell food) and takes about 20 to 30 minutes.',
  'Your answers are saved on this device as you go, so you can stop and come back later.',
  'It helps to have these ready: your company registration and VAT numbers if you have them, your insurance policy numbers, a logo and product photos, and the names and phone numbers of your contact people.',
];

function StartPanel() {
  return (
    <>
      <VendorAgreementIntro />
      <ul className="list-disc space-y-2 pl-6 font-sans text-[16px] text-ink">
        {START_HELPER_LINES.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </>
  );
}

function BusinessPanel(common: CommonProps) {
  return (
    <VendorSection heading="Vendor & business details">
      <VendorContactFieldset {...common} />
    </VendorSection>
  );
}

function AddressPanel(common: CommonProps) {
  return (
    <VendorSection heading="Business address">
      <div className="space-y-5">
        <VendorBusinessAddressFieldset {...common} />
      </div>
    </VendorSection>
  );
}

const YES_NO_OPTIONS = [
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];

function toGasAnswer(value: string): '' | 'true' | 'false' {
  return value === 'true' || value === 'false' ? value : '';
}

function SellPanel(common: CommonProps) {
  return (
    <VendorSection heading="Vendor category & products">
      <VendorCategoryFieldset {...common} />
    </VendorSection>
  );
}

function StandPanel(
  p: CommonProps & {
    standPrices?: VendorStandPriceQuote[] | null;
    summary: VendorOrderSummary;
    editMode: boolean;
  },
) {
  const common = { state: p.state, onFieldChange: p.onFieldChange, disabled: p.disabled };
  if (p.editMode) {
    return (
      <>
        <LockedAnswers
          heading="Your stand"
          rows={[
            ['Stand size', STAND_SIZE_DISPLAY_LABELS[p.state.boothSize] ?? p.state.boothSize],
            ['Tables', p.state.tableCount || '0'],
            ['Chairs', p.state.chairCount || '0'],
          ]}
        />
        <VendorSection heading="Stand requirements" notes={[STAND_REQUIREMENTS_NOTE]}>
          <VendorBoothPositionFieldset {...common} />
        </VendorSection>
      </>
    );
  }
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
    </>
  );
}

function PowerPanel(common: CommonProps & { editMode: boolean }) {
  return (
    <>
      <VendorSection heading="Electricity & water" notes={[ELECTRICITY_NOTE]}>
        <VendorBoothUtilitiesFieldset {...common} />
      </VendorSection>
      {isGasEquipmentApplicable() && common.editMode ? (
        <LockedAnswers
          heading="Gas and oil cooking & heat-producing equipment"
          rows={[['Bringing gas equipment', gasAnswerText(common.state)]]}
        />
      ) : isGasEquipmentApplicable() ? (
        <VendorSection heading="Gas and oil cooking & heat-producing equipment" notes={GAS_NOTES}>
          <VendorBooleanRadioField
            fieldKey="bringsGasEquipment"
            label={GAS_QUESTION}
            options={YES_NO_OPTIONS}
            value={common.state.bringsGasEquipment}
            onChange={(v) => common.onFieldChange('bringsGasEquipment', toGasAnswer(v))}
            disabled={common.disabled}
            required
          />
          {bringsGas(common.state) ? (
            <VendorGasEquipmentTable
              value={common.state.gasEquipmentEntries}
              onChange={(rows) => common.onFieldChange('gasEquipmentEntries', rows)}
              disabled={common.disabled}
            />
          ) : null}
        </VendorSection>
      ) : null}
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

function ListingPanel(common: CommonProps) {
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

function OnDayPanel(common: CommonProps) {
  return (
    <>
      <VendorSection heading="Waste, cleaning and environmental impacts" notes={[WASTE_NOTE]}>
        <VendorWasteFieldset {...common} />
      </VendorSection>
      <VendorSection heading="Payment methods you offer at your stand" notes={[CUSTOMER_PAYMENTS_NOTE]}>
        <VendorPaymentMethodsField {...common} />
      </VendorSection>
      <VendorSection heading="Insurance" notes={INSURANCE_NOTES}>
        <VendorInsuranceFields {...common} />
      </VendorSection>
    </>
  );
}

function FoodPanel(common: CommonProps) {
  if (!isFoodRetailer(common.state)) return null;
  return (
    <VendorSection heading="Food vendors">
      <VendorDocumentsFieldset {...common} />
    </VendorSection>
  );
}

function CheckPanel(
  p: CommonProps & {
    onGoToStep: (stepIndex: number) => void;
    summary: VendorOrderSummary;
    editMode: boolean;
  },
) {
  return (
    <VendorCheckAnswers
      state={p.state}
      summary={p.summary}
      onChange={p.onGoToStep}
      disabled={p.disabled}
      hideSummary={p.editMode}
    />
  );
}

function AgreePanel(p: CommonProps & { summary: VendorOrderSummary; editMode: boolean }) {
  const common = { state: p.state, onFieldChange: p.onFieldChange, disabled: p.disabled };
  return (
    <>
      {p.editMode ? null : (
        <VendorSection heading="Confirmation of booking" notes={[CONFIRMATION_NOTE]} />
      )}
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
      {p.editMode ? null : <VendorOrderSummaryFull summary={p.summary} />}
    </>
  );
}

function stepContent(id: VendorRegisterStepId, p: VendorRegisterStepPanelsProps): ReactNode {
  const common = { state: p.state, onFieldChange: p.onFieldChange, disabled: p.disabled };
  const editMode = p.editMode === true;
  switch (id) {
    case 'start':
      return <StartPanel />;
    case 'business':
      return <BusinessPanel {...common} />;
    case 'address':
      return <AddressPanel {...common} />;
    case 'sell':
      return <SellPanel {...common} />;
    case 'contacts':
      return <VendorContactsFieldset {...common} />;
    case 'stand':
      return (
        <StandPanel
          {...common}
          standPrices={p.standPrices}
          summary={p.summary}
          editMode={editMode}
        />
      );
    case 'power':
      return <PowerPanel {...common} editMode={editMode} />;
    case 'logistics':
      return <LogisticsPanel {...common} />;
    case 'listing':
      return <ListingPanel {...common} />;
    case 'onday':
      return <OnDayPanel {...common} />;
    case 'food':
      return <FoodPanel {...common} />;
    case 'check':
      return (
        <CheckPanel
          {...common}
          onGoToStep={p.onGoToStep}
          summary={p.summary}
          editMode={editMode}
        />
      );
    case 'agree':
      return <AgreePanel {...common} summary={p.summary} editMode={editMode} />;
  }
}

/** Pages whose questions are all optional or that ask nothing carry no "(optional)" line. */
const PAGES_WITHOUT_OPTIONAL_LINE: readonly VendorRegisterStepId[] = ['start', 'check', 'agree'];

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
          {PAGES_WITHOUT_OPTIONAL_LINE.includes(step.id) ? null : (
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
