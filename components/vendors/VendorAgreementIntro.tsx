import { vendorSectionHeadingClass } from './VendorSection';

// Lee-Ann's welcome and agreement text, word for word, on the "Before you start" page
// (copy-blocks.golden.json "agreementIntro"). There is no checkbox here: the agreement is
// accepted once, on the last page. The text is shown in full, not in a scroll box.
const HEADING_ID = 'vendor-register-agreement-intro-heading';

const AGREEMENT_INTRO_PARAGRAPHS = [
  'We are pleased to welcome you as a pre-approved vendor at the 2027 SAOC National Orchid Show.',
  'This Vendor Registration Form and Agreement is intended to collect the information required by the Show Organising Committee to plan and manage your participation in the show. The information provided will be used for stand allocation, exhibitor and staff access, equipment and utility requirements, deliveries and logistics, security, marketing and programme information, and any permits, certificates or regulatory requirements applicable to your business or activities.',
  'Please complete all applicable sections of this form in full and provide any supporting documentation requested. Accurate and complete information is essential to enable the organisers to plan the vendor area safely and efficiently and to meet the operational, venue and regulatory requirements of the event.',
  'This form also serves as the formal agreement between the vendor and the Show Organising Committee in respect of participation in the 2027 SAOC National Orchid Show. By completing and submitting this form, the vendor confirms that the information provided is accurate and complete, agrees to comply with the requirements applicable to their participation, and accepts the 2027 SAOC National Show Vendor Terms and Conditions contained in this document.',
  "Completion and submission of this form, together with the required payment and supporting documentation, confirms the vendor's participation and acceptance of the terms and conditions governing their involvement in the 2027 SAOC National Orchid Show.",
];

export function VendorAgreementIntro() {
  return (
    <div className="space-y-3">
      <h3 id={HEADING_ID} className={vendorSectionHeadingClass}>
        Vendor registration form and agreement
      </h3>
      <div
        data-vendor-agreement-intro=""
        className="space-y-3 border border-rule-soft bg-parchment p-4 font-sans text-[16px] leading-relaxed text-ink"
      >
        {AGREEMENT_INTRO_PARAGRAPHS.map((paragraph) => (
          <p key={paragraph}>{paragraph}</p>
        ))}
      </div>
    </div>
  );
}
