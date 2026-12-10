import type {
  VendorRegisterFieldChangeHandler,
  VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import { VendorFormField } from './VendorFormField';

// M2 F20 (vendor-gated-registration-flow) -- the 26 Aug source doc's 6-point "VENDOR
// DECLARATION" (verbatim) and the signature block. Round 1 F4: the review page renders the two
// parts under their own section headings ("Vendor declaration", "Vendor / Authorised
// Representative"), so neither part carries a heading here. The 14-clause terms prose is in
// VendorTermsFieldset, linked from the acceptance checkbox on the last page.
interface VendorSignatureBlockProps {
  state: VendorRegisterFormState;
  onFieldChange: VendorRegisterFieldChangeHandler;
  disabled: boolean;
}

// The 6 declaration points, verbatim from the source doc's "VENDOR DECLARATION" section.
const DECLARATION_POINTS = [
  'I/We confirm that the information supplied in this Vendor Registration Form is true, accurate and complete to the best of my/our knowledge.',
  'I/We confirm that I/We have disclosed all products, services, activities and equipment intended to be offered, displayed, demonstrated or undertaken at the 2027 SAOC National Orchid Show.',
  'I/We confirm that I/We have read, understood and agree to comply with the 2027 SAOC National Orchid Show Vendor Terms & Conditions set out below.',
  'I/We agree to comply with all applicable South African laws, regulations, permits, health and safety requirements, plant health requirements, municipal requirements and venue rules applicable to my/our participation in the Show.',
  'I/We undertake to obtain and maintain, at my/our own cost, all permits, licences, certificates, approvals and other authorisations required for my/our business, products, activities and participation in the Show.',
  'I/We will not sell, display, demonstrate or promote products or undertake activities that have not been declared in this registration form where such declaration is required, or where prior approval has been requested by the Show Organising Committee.',
];

// "10 December 2026": the long South African date, the same on server and browser.
const LONG_SAST_DATE = new Intl.DateTimeFormat('en-ZA', {
  timeZone: 'Africa/Johannesburg',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

function longSastDate(now: Date): string {
  return LONG_SAST_DATE.format(now);
}

export function VendorDeclarationList() {
  return (
    <ol className="list-decimal space-y-2 pl-5 font-sans text-[16px] leading-relaxed text-ink">
      {DECLARATION_POINTS.map((point) => (
        <li key={point}>{point}</li>
      ))}
    </ol>
  );
}

// Position and Business name are READ-ONLY reflections of contactPosition/businessName, never a
// second editable input -- see the M2 golden README's "The signature block".
export function VendorSignatureBlock({ state, onFieldChange, disabled }: VendorSignatureBlockProps) {
  return (
    <div className="space-y-3">
      <VendorFormField
        fieldKey="signatureFullName"
        autoComplete="name"
        label="Full name (signature)"
        htmlType="text"
        value={state.signatureFullName}
        onChange={(v) => onFieldChange('signatureFullName', v)}
        disabled={disabled}
        required
        maxLength={150}
      />
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <dt className="nos-form-label">Position</dt>
          <dd className="font-sans text-[15px] text-ink">{state.contactPosition || '—'}</dd>
        </div>
        <div>
          <dt className="nos-form-label">Business name</dt>
          <dd className="font-sans text-[15px] text-ink">{state.businessName || '—'}</dd>
        </div>
        <div>
          {/* @qa finding, 2026-09-01: this block only renders on the live, unsubmitted form, so
              there is no real submittedAt to show; the browser clock is today's date, and the
              label says so rather than "(date of submission)". */}
          <dt className="nos-form-label">
            Today&apos;s date
          </dt>
          <dd className="font-sans text-[15px] text-ink">{longSastDate(new Date())}</dd>
        </div>
      </dl>
    </div>
  );
}
