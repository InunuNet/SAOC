import type { ReactNode } from 'react';

import type { VendorApplication, VendorStandOrderStatus, VendorSubmission } from '@/types/index';
import { formatAdminDateTime } from '@/lib/admin-format';
import { canReopenForCorrections } from '@/lib/vendor-code-reissue';
import { getBoothTypeLabel } from '@/lib/vendor-booth-type-labels';
import {
  AUTO_APPROVED_LABEL,
  PAYMENT_LINK_EMAIL_NOT_SENT_LABEL,
  isAutoApproved,
  paymentLinkEmailNotSent,
} from '@/lib/vendor-auto-approval';
import { listingStatusLines } from '@/lib/vendor-listing-status';
import { vendorApplicationStandSizeLabel } from '@/lib/vendor-application-stand-size-label';
import { vendorCategoryLabels } from '@/lib/vendor-category-labels';
import {
  ENTITY_TYPE_LABELS,
  FOOD_CERTIFICATION_LABELS,
  humanise,
  PAYMENT_METHOD_LABELS,
  WASTE_TYPE_LABELS,
} from '@/lib/vendor-submission-labels';
import { setupSlotLabel, VENDOR_SETUP_DAYS } from '@/lib/vendor-setup-slots';
import { formatVehicleForDisplay, vehiclesForDisplay } from '@/lib/vendor-vehicles';
import { MAX_PRODUCT_PHOTO_COUNT } from '@/lib/vendor-product-photos';
import {
  compareStandSize,
  STAND_SIZE_DISPLAY_LABELS,
  type StandOrderSizeFacts,
} from '@/lib/vendor-stand-paid-size';
import { STAND_PAYMENT_LABELS } from '@/lib/vendor-stand-payment-labels';
import type { StandLinkAdminState, StandLinkAdminView } from '@/lib/vendor-stand-payment-link';
import { vendorEditFieldLabels } from '@/lib/vendor-edit-field-labels';
import { CARD_CLASS } from './tokens';
import { VendorReopenFormControl } from './VendorReopenFormControl';

// Read-only view of one full vendor registration. Every field is read as optional and
// untrusted: pre-M2 documents lack most M2 fields and carry deprecated shapes, and a table
// field may hold anything. Nothing here throws on undefined, null or a wrongly typed value.

const NOT_PROVIDED = '—';

interface VendorSubmissionDetailProps {
  submission: VendorSubmission;
  /** Status of the vendorStandOrders doc with the same id; null when none exists. */
  standOrderStatus: VendorStandOrderStatus | null;
  /** Size and price on the stand order, for the paid-versus-registered comparison; null when none. */
  standOrderSize: StandOrderSizeFacts | null;
  /** Best-effort match (business name and email); null when zero or several rows match. */
  application: VendorApplication | null;
  /** SEC-22: link state and ledger facts, derived server-side; never carries a link nonce. */
  standPayment: StandPaymentFacts;
}

export interface StandPaymentFacts {
  link: StandLinkAdminView;
  settledFromEarlierAttempt: boolean;
  exceptions: ReadonlyArray<{
    kind: 'duplicate' | 'unmatched';
    gatewayPaymentId: string | null;
    grossAmountCents: number | null;
    recordedAt: Date | null;
  }>;
  /** Confirmed extra payments past the 50 listed above: counted, not itemised (email has each). */
  overflowCount: number;
}

const LINK_STATE_LABELS: Record<StandLinkAdminState, string> = {
  none: 'No link issued yet',
  active: 'Active',
  expired: 'Expired',
  revoked: 'Disabled',
  malformed: 'Needs a new link',
};
const EXCEPTION_KIND_LABELS = {
  duplicate: 'Second payment on a paid stand',
  unmatched: 'Payment not matched to an open attempt',
} as const;
const CENTS_PER_RAND = 100;

type DetailRow = { label: string; value: ReactNode };

const BOOTH_SIZE_LABELS = STAND_SIZE_DISPLAY_LABELS;
const SOCIAL_FIELDS: ReadonlyArray<readonly [string, keyof VendorSubmission]> = [
  ['Facebook', 'facebookHandle'],
  ['Instagram', 'instagramHandle'],
  ['TikTok', 'tiktokHandle'],
  ['YouTube', 'youtubeHandle'],
  ['Other social media', 'otherSocialMediaHandle'],
];

function text(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function yesNo(value: unknown): string | null {
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  return null;
}

function labelled(value: unknown, labels: Readonly<Record<string, string>>): string | null {
  const slug = text(value);
  return slug === null ? null : (labels[slug] ?? humanise(slug));
}

function labelledList(value: unknown, labels: Readonly<Record<string, string>>): string | null {
  if (!Array.isArray(value)) return null;
  const items = value
    .map((entry) => labelled(entry, labels))
    .filter((entry): entry is string => entry !== null);
  return items.length > 0 ? items.join(', ') : null;
}

/** Known category slugs use the form labels; a retired slug (pre-M2) is humanised, never shown raw. */
function categoryList(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const items = value
    .map((entry) => text(entry))
    .filter((slug): slug is string => slug !== null)
    .map((slug) => {
      const label = vendorCategoryLabels([slug]);
      return label === slug ? humanise(slug) : label;
    });
  return items.length > 0 ? items.join(', ') : null;
}

function when(value: unknown): string | null {
  if (value instanceof Date || typeof value === 'string') {
    const formatted = formatAdminDateTime(value);
    return formatted === NOT_PROVIDED ? null : formatted;
  }
  return null;
}

/** Upload paths are shown as the file's base name only; never a full storage path. */
function baseName(path: unknown): string | null {
  const full = text(path);
  if (full === null) return null;
  return full.split('/').filter(Boolean).pop() ?? null;
}

function upload(path: unknown, uploadedAt: unknown): string | null {
  const name = baseName(path);
  if (name === null) return null;
  const at = when(uploadedAt);
  return at === null ? name : `${name} (uploaded ${at})`;
}

function joined(parts: Array<string | null>, separator = ' · '): string | null {
  const present = parts.filter((part): part is string => part !== null);
  return present.length > 0 ? present.join(separator) : null;
}

function withOther(main: string | null, other: unknown): string | null {
  const extra = text(other);
  if (extra === null) return main;
  return main === null ? extra : `${main} (${extra})`;
}

function row(label: string, value: ReactNode | null | undefined): DetailRow {
  return { label, value: value ?? null };
}

/** A row that exists only when the (legacy) field is present on the document. */
function legacyRow(label: string, value: string | null): DetailRow[] {
  return value === null ? [] : [row(`${label} (legacy)`, value)];
}

/** Repeating-table rows: non-object rows are skipped, absent cells render as the dash. */
function tableRows(entries: unknown, columns: ReadonlyArray<readonly [string, string]>): ReactNode {
  if (!Array.isArray(entries)) return null;
  const objects = entries.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  );
  if (objects.length === 0) return null;
  return (
    <ul className="space-y-1">
      {objects.map((entry, index) => (
        <li key={index}>
          {columns.map(([label, key]) => `${label}: ${text(entry[key]) ?? NOT_PROVIDED}`).join(' · ')}
        </li>
      ))}
    </ul>
  );
}

function Section({ title, note, rows }: { title: string; note?: string; rows: DetailRow[] }) {
  return (
    <section className={CARD_CLASS}>
      <h2 className="font-serif text-[22px] font-semibold text-ink">{title}</h2>
      {note ? <p className="mt-1 font-sans text-[13px] text-muted">{note}</p> : null}
      <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 border-t border-rule-soft pt-4 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)]">
        {rows.map((item) => (
          <div key={item.label} className="contents">
            <dt className="font-sans text-[13px] text-muted">{item.label}</dt>
            <dd className="min-w-0 break-words font-sans text-[14px] text-ink">
              {item.value ?? <span className="text-muted">{NOT_PROVIDED}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function businessRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Business name', text(s.businessName)),
    row(
      'Trading name',
      s.tradingNameSameAsBusiness === true ? 'Same as business name' : text(s.tradingName),
    ),
    row(
      'Business entity type',
      withOther(labelled(s.businessEntityType, ENTITY_TYPE_LABELS), s.businessEntityTypeOther),
    ),
    row('CIPC number', text(s.cipcNumber)),
    row('VAT registered', yesNo(s.vatRegistered)),
    row('VAT number', text(s.vatNumber)),
    row('Country of business registration', text(s.countryOfBusinessRegistration)),
    row('Physical address', text(s.physicalAddress)),
    row(
      'Postal address',
      s.postalAddressSameAsPhysical === true ? 'Same as physical address' : text(s.postalAddress),
    ),
    row('Website', text(s.website)),
    ...SOCIAL_FIELDS.map(([label, key]) => row(label, text(s[key]))),
    ...legacyRow('Social media handle', text(s.socialMediaHandle)),
    row('Status', labelled(s.status, {})),
    row('Submitted', when(s.submittedAt)),
    ...(isAutoApproved(s)
      ? [row('Registration approval', AUTO_APPROVED_LABEL), row('Approved', when(s.approvedAt))]
      : [row('Reviewed by', text(s.reviewedBy)), row('Reviewed', when(s.reviewedAt))]),
    ...(paymentLinkEmailNotSent(s) ? [row('Payment link', PAYMENT_LINK_EMAIL_NOT_SENT_LABEL)] : []),
  ];
}

function contactRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Contact person', text(s.contactPersonName)),
    row('Position', text(s.contactPosition)),
    row('Email', text(s.contactEmail)),
    row('Cell phone', text(s.contactCellPhone)),
    row('Alternative contact number', text(s.alternativeContactNumber)),
    row('Accounts contact name', text(s.accountsContactName)),
    row('Accounts contact email', text(s.accountsContactEmail)),
  ];
}

function emergencyRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Name', text(s.emergencyContactName)),
    row('Relationship', text(s.emergencyContactRelationship)),
    row('Cell phone', text(s.emergencyContactCellPhone)),
  ];
}

function productRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Category', withOther(categoryList(s.vendorCategory), s.vendorCategoryOther)),
    row('Product description', text(s.productDescription)),
    row('Bio', text(s.bio)),
    row('Sells live plants', yesNo(s.sellsLivePlants)),
    row(
      'Live plant types',
      withOther(labelledList(s.livePlantTypes, {}), s.livePlantTypesOther),
    ),
    row('Plants imported for the event', yesNo(s.plantsImportedForEvent)),
    row('Import country of origin', text(s.importCountryOfOrigin)),
    row('CITES listed species', yesNo(s.citesListedSpecies)),
    row('Phytosanitary / import permit', text(s.phytosanitaryPermitNumber)),
    row('CITES permit', text(s.citesPermitNumber)),
    row(
      'Note',
      <span className="text-[12px] text-muted">
        Permit and certificate numbers are recorded as submitted and have not been verified by SAOC.
      </span>,
    ),
  ];
}

function foodRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Certifications', labelledList(s.foodVendorCertifications, FOOD_CERTIFICATION_LABELS)),
    row('Food-handling certificate', text(s.foodHandlingCertificateNumber)),
    row('Food items', text(s.foodItemList)),
    row('Health and trading documentation', text(s.foodHealthTradingDocumentation)),
    row('Food prepared on site', yesNo(s.foodPreparationOnSite)),
    row('Cooking on site', yesNo(s.foodCookingOnSite)),
  ];
}

function paidSizeRows(s: VendorSubmission, order: StandOrderSizeFacts | null): DetailRow[] {
  const result = compareStandSize(s, order);
  const sizeRows =
    result.sizeLabel !== null && result.sizeKey !== null
      ? [
          row(
            result.sizeLabel,
            `${BOOTH_SIZE_LABELS[result.sizeKey] ?? result.sizeKey}${
              result.statusNote !== null ? ` (${result.statusNote})` : ''
            }`,
          ),
        ]
      : [];
  return [
    ...sizeRows,
    ...(result.amountText !== null ? [row('Amount paid', result.amountText)] : []),
    ...(result.notice !== null
      ? [row('Check', <span className="text-[var(--status-warning)]">{result.notice}</span>)]
      : []),
  ];
}

function boothRows(s: VendorSubmission, order: StandOrderSizeFacts | null): DetailRow[] {
  const size = labelled(s.boothSize, BOOTH_SIZE_LABELS);
  return [
    size !== null
      ? row('Stand size', size)
      : row('Stand count (legacy)', text(s.boothCount)),
    ...paidSizeRows(s, order),
    row('Stand position', getBoothTypeLabel(text(s.boothType)) ?? labelled(s.boothType, {})),
    row('Tables', text(s.tableCount)),
    row('Chairs', text(s.chairCount)),
    row('Position request', text(s.boothPositionRequest)),
    row('Adjacent stand requested', yesNo(s.adjacentBoothRequested)),
    row('Adjacent vendor name', text(s.adjacentBoothVendorName)),
    row('Special display requirements', text(s.specialDisplayRequirements)),
    row('Stand number', text(s.boothNumber)),
  ];
}

function electricalRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Power required', yesNo(s.powerRequired)),
    row('Electrical outlets required', text(s.electricalOutletsRequired)),
    row(
      'Electrical equipment',
      tableRows(s.electricalEquipmentEntries, [
        ['Equipment', 'equipment'],
        ['Quantity', 'quantity'],
        ['Wattage', 'wattage'],
        ['Running time per day', 'runningTimePerDay'],
      ]),
    ),
    ...legacyRow('Electrical load', text(s.electricalLoad)),
    ...legacyRow('Electrical equipment list', text(s.electricalEquipmentList)),
    row('Equipment runs continuously', yesNo(s.electricalEquipmentContinuousOperation)),
    row('Continuous operation details', text(s.electricalEquipmentContinuousDetails)),
    row('Water required', yesNo(s.waterRequired)),
    row('Intended water use', text(s.waterIntendedUse)),
    row('Wastewater drainage required', yesNo(s.wastewaterDrainageRequired)),
    row('Wastewater drainage details', text(s.wastewaterDrainageDetails)),
  ];
}

function gasRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Bringing gas, open-flame or heat equipment', yesNo(s.bringsGasEquipment)),
    ...legacyRow('Gas or heat equipment used', yesNo(s.gasOrHeatEquipmentUsed)),
    row(
      'Gas equipment',
      tableRows(s.gasEquipmentEntries, [
        ['Equipment type', 'equipmentType'],
        ['Gas type', 'gasType'],
        ['Cylinder size', 'cylinderSize'],
        ['Cylinders', 'cylinderCount'],
      ]),
    ),
    ...legacyRow('Gas equipment type', text(s.gasEquipmentType)),
    ...legacyRow('Gas fuel type', text(s.gasFuelType)),
    ...legacyRow('Gas cylinder size', text(s.gasCylinderSize)),
    ...legacyRow('Gas cylinder count', text(s.gasCylinderCount)),
    row('Gas safety information', text(s.gasSafetyInformation)),
  ];
}

function setupDayLabel(day: unknown): string | null {
  const value = text(day);
  return value === null ? null : (VENDOR_SETUP_DAYS.find((d) => d.value === value)?.label ?? value);
}

function setupSlotText(slot: unknown): string | null {
  const value = text(slot);
  return value === null ? null : setupSlotLabel(value);
}

function staffRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Number of staff', text(s.staffCount)),
    ...legacyRow('Staff on setup day', text(s.staffCountSetupDay)),
    ...legacyRow('Staff on day 1', text(s.staffCountDay1)),
    ...legacyRow('Staff on day 2', text(s.staffCountDay2)),
    ...legacyRow('Staff on day 3', text(s.staffCountDay3)),
    ...legacyRow('Staff on breakdown day', text(s.staffCountBreakdownDay)),
    ...legacyRow('Staff per day', text(s.staffPerDay)),
    row('Exhibitor passes required', yesNo(s.exhibitorPassesRequired)),
    row('Exhibitor passes', text(s.exhibitorPassesCount)),
    row('Vehicle type', withOther(labelled(s.vehicleType, {}), s.vehicleTypeOther)),
    row('Vehicle height', text(s.vehicleHeight)),
    row('Vehicle length', text(s.vehicleLength)),
    row('Trailer attached', yesNo(s.trailerAttached)),
    ...vehiclesForDisplay(s).map((vehicle, index) =>
      row(`Vehicle ${index + 1}`, formatVehicleForDisplay(vehicle)),
    ),
    ...legacyRow('Vehicle registrations', text(s.vehicleRegistrations)),
    row('Set-up day', setupDayLabel(s.setupDay)),
    row('Set-up time slot', setupSlotText(s.setupSlot)),
    ...legacyRow('Load-in slot', text(s.loadInSlot)),
    row('Load-out slot', text(s.loadOutSlot)),
  ];
}

function uploadRows(s: VendorSubmission): DetailRow[] {
  const photoCount = [s.productPhoto1Path, s.productPhoto2Path, s.productPhoto3Path].filter(
    (path) => baseName(path) !== null,
  ).length;
  return [
    row('Marketing permission', labelled(s.marketingPermission, {})),
    row('Logo', upload(s.logoPath, s.logoUploadedAt)),
    row('Product photo 1', upload(s.productPhoto1Path, s.productPhoto1UploadedAt)),
    row('Product photo 2', upload(s.productPhoto2Path, s.productPhoto2UploadedAt)),
    row('Product photo 3', upload(s.productPhoto3Path, s.productPhoto3UploadedAt)),
    row('Product photos uploaded', `${photoCount}/${MAX_PRODUCT_PHOTO_COUNT}`),
    row(
      'Public listing',
      text(s.listingDocumentId)
        ? (joined(['Published', when(s.listingPublishedAt)], ' ') ?? 'Published')
        : 'Not published',
    ),
    row(
      'Listing status',
      <ul className="space-y-1">
        {listingStatusLines(s).map((line) => (
          <li key={line.code} className={line.warning ? 'text-[var(--status-warning)]' : undefined}>
            {line.text}
          </li>
        ))}
      </ul>,
    ),
  ];
}

function insuranceRows(s: VendorSubmission): DetailRow[] {
  return [
    ...legacyRow('Public liability insurance', yesNo(s.hasPublicLiabilityInsurance)),
    row('Public liability policy number', text(s.publicLiabilityInsurancePolicyNumber)),
    row('Product liability insurance', labelled(s.productLiabilityInsuranceStatus, {})),
    row('Product liability policy number', text(s.productLiabilityInsurancePolicyNumber)),
  ];
}

function linkRow(link: StandLinkAdminView): DetailRow {
  const parts = [LINK_STATE_LABELS[link.state]];
  const issued = when(link.issuedAt);
  if (issued) parts.push(`issued ${issued}`);
  const revoked = when(link.revokedAt);
  if (revoked) parts.push(`disabled ${revoked}`);
  return row('Payment link', parts.join(' · '));
}

function exceptionRows(facts: StandPaymentFacts): DetailRow[] {
  if (facts.exceptions.length === 0 && facts.overflowCount === 0) return [];
  const lines = facts.exceptions.map((entry) =>
    joined([
      EXCEPTION_KIND_LABELS[entry.kind],
      entry.grossAmountCents === null ? null : `R${(entry.grossAmountCents / CENTS_PER_RAND).toFixed(2)}`,
      entry.gatewayPaymentId,
      when(entry.recordedAt),
    ]),
  );
  if (facts.overflowCount > 0) {
    lines.push(`${facts.overflowCount} more not listed here: see the admin emails for each one`);
  }
  // One <li> per payment, as the Listing status row does: the shared dd collapses newlines.
  return [
    row(
      'Extra payments',
      <ul className="space-y-1">
        {lines.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ul>,
    ),
  ];
}

function paymentRows(
  s: VendorSubmission,
  standOrderStatus: VendorStandOrderStatus | null,
  facts: StandPaymentFacts,
): DetailRow[] {
  const stand =
    standOrderStatus === null
      ? STAND_PAYMENT_LABELS['not-started']
      : (STAND_PAYMENT_LABELS[standOrderStatus] ?? humanise(String(standOrderStatus)));
  return [
    row('Stand payment (gateway)', stand),
    ...(facts.settledFromEarlierAttempt ? [row('Settled from an earlier attempt', 'Yes')] : []),
    linkRow(facts.link),
    ...exceptionRows(facts),
    row('Payment methods offered at stand', labelledList(s.paymentMethodsAccepted, PAYMENT_METHOD_LABELS)),
    row('Payment reference', text(s.paymentReference)),
    row('Proof of payment', upload(s.proofOfPaymentPath, s.proofOfPaymentUploadedAt)),
    row(
      'Office payment',
      typeof s.paymentReceived === 'boolean' ? (s.paymentReceived ? 'Received' : 'Not received') : null,
    ),
    row('Confirmed by', text(s.paymentConfirmedBy)),
    row('Confirmed', when(s.paymentConfirmedAt)),
  ];
}

function correctionRows(s: VendorSubmission, application: VendorApplication | null): DetailRow[] {
  const reopened = when(application?.editReopenedAt);
  const open = reopened !== null && !isEditDone(application);
  const history = Array.isArray(s.editHistory) ? s.editHistory : [];
  const last = history.length > 0 ? history[history.length - 1] : null;
  return [
    row(
      'Form status',
      reopened === null ? 'Not reopened' : open ? `Open for corrections (reopened ${reopened})` : `Closed (reopened ${reopened})`,
    ),
    row('Last updated by vendor', last ? when(last.at) : null),
    row(
      'Fields changed',
      last && Array.isArray(last.changedFields) ? vendorEditFieldLabels(last.changedFields).join(', ') || null : null,
    ),
  ];
}

/** True once the vendor sent their correction: every reopening clears editCompletedAt, and the
 *  correction sets it (lib/vendor-registration-edit.ts isEditWindowOpen uses the same rule). */
function isEditDone(application: VendorApplication | null): boolean {
  return application?.editReopenedAt instanceof Date && application.editCompletedAt instanceof Date;
}

function declarationRows(s: VendorSubmission): DetailRow[] {
  return [
    row('Terms accepted', yesNo(s.termsAccepted)),
    row('Signature (full name)', text(s.signatureFullName)),
    row('Submitted', when(s.submittedAt)),
  ];
}

function applicationRows(application: VendorApplication): DetailRow[] {
  return [
    row(
      'Stand size',
      text(vendorApplicationStandSizeLabel(application.indicativeBoothCount)),
    ),
    row('Category', categoryList(application.vendorCategory)),
    row('Status', labelled(application.status, {})),
    row('Submitted', when(application.submittedAt)),
    row('Reviewed by', text(application.reviewedBy)),
    row('Reviewed', when(application.reviewedAt)),
  ];
}

export function VendorSubmissionDetail({
  submission,
  standOrderStatus,
  standOrderSize,
  application,
  standPayment,
}: VendorSubmissionDetailProps) {
  return (
    <div className="space-y-6">
      <Section title="Business" rows={businessRows(submission)} />
      <Section title="Contact" rows={contactRows(submission)} />
      <Section title="Emergency contact" rows={emergencyRows(submission)} />
      <Section title="Products and permits" rows={productRows(submission)} />
      <Section title="Food" rows={foodRows(submission)} />
      <Section title="Stand" rows={boothRows(submission, standOrderSize)} />
      <Section title="Electrical and water" rows={electricalRows(submission)} />
      <Section title="Gas and heat" rows={gasRows(submission)} />
      <Section title="Staff and vehicles" rows={staffRows(submission)} />
      <Section
        title="Storage"
        rows={[row('Storage risk acknowledged', yesNo(submission.storageRiskAcknowledged))]}
      />
      <Section
        title="Waste"
        rows={[
          row('Waste types', withOther(labelledList(submission.wasteTypes, WASTE_TYPE_LABELS), submission.wasteTypesOther)),
          row('Special waste requirements', text(submission.specialWasteRequirements)),
        ]}
      />
      <Section title="Marketing and uploads" rows={uploadRows(submission)} />
      <Section title="Insurance" rows={insuranceRows(submission)} />
      <Section title="Payment" rows={paymentRows(submission, standOrderStatus, standPayment)} />
      <Section title="Declaration and terms" rows={declarationRows(submission)} />
      {application ? (
        <>
          <Section title="Corrections" rows={correctionRows(submission, application)} />
          {canReopenForCorrections(application) ? (
            <div className={CARD_CLASS}>
              <VendorReopenFormControl submissionId={submission.id} />
            </div>
          ) : null}
        </>
      ) : null}
      {application ? (
        <Section
          title="Original application"
          note="Matched by business name and email."
          rows={applicationRows(application)}
        />
      ) : (
        <section className={CARD_CLASS}>
          <h2 className="font-serif text-[22px] font-semibold text-ink">Original application</h2>
          <p className="mt-1 font-sans text-[13px] text-muted">Matched by business name and email.</p>
          <p className="mt-4 font-sans text-[14px] text-muted">No single matching application found.</p>
        </section>
      )}
    </div>
  );
}
