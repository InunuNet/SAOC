// "Check your answers": every answered field of the vendor registration, grouped by page, for the
// top of the last page. Pure and client-safe. Labels follow the page wording; a field with no
// answer is left out. The welcome page and the final page (terms, signature) are not listed; Food is listed only for a food vendor.
import { composeVendorAddress, parseVendorAddressParts } from './vendor-address';
import {
  isPostalAddressFieldApplicable,
  type VendorRegisterFormState,
} from './vendor-register-form-payload';
import { getBoothTypeLabel } from './vendor-booth-type-labels';
import { vendorCategoryLabels } from './vendor-category-labels';
import { MARKETING_PERMISSION_OPTIONS } from './vendor-marketing-permission-options';
import { VENDOR_STAND_SIZE_OPTIONS } from './vendor-stand-size-options';
import { setupSlotLabel, VENDOR_SETUP_DAYS } from './vendor-setup-slots';
import {
  ENTITY_TYPE_LABELS,
  FOOD_CERTIFICATION_LABELS,
  humanise,
  PAYMENT_METHOD_LABELS,
  WASTE_TYPE_LABELS,
} from './vendor-submission-labels';
import {
  isVendorRegisterStepShown,
  VENDOR_REGISTER_STEPS,
  type VendorRegisterStepId,
} from './vendor-register-steps';

/** Pages with no answers of their own: the welcome page, this summary and the final page. */
const PAGES_WITHOUT_ANSWERS: readonly VendorRegisterStepId[] = ['start', 'check', 'agree'];

export interface VendorReviewRow {
  fieldKey: string;
  label: string;
  value: string;
}

export interface VendorReviewGroup {
  stepIndex: number;
  stepId: VendorRegisterStepId;
  title: string;
  rows: VendorReviewRow[];
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  businessName: 'Business name',
  tradingNameSameAsBusiness: 'Trading name is the same as the business name',
  tradingName: 'Trading name',
  businessEntityType: 'Type of business',
  businessEntityTypeOther: 'Type of business (other)',
  cipcNumber: 'Company registration number',
  vatRegistered: 'VAT registered',
  vatNumber: 'VAT number',
  countryOfBusinessRegistration: 'Country of business registration',
  physicalAddressParts: 'Physical address',
  postalAddressSameAsPhysical: 'Postal address is the same as the physical address',
  postalAddressParts: 'Postal address',
  vendorCategory: 'Vendor category',
  vendorCategoryOther: 'Vendor category (other)',
  productDescription: 'Products you will sell',
  foodItemList: 'Food items',
  citesListedSpecies: 'Plants on the CITES list',
  citesPermitNumber: 'CITES permit number',
  phytosanitaryPermitNumber: 'Phytosanitary permit number',
  contactPersonName: 'Contact person',
  contactPosition: 'Position',
  contactEmail: 'Email',
  contactCellPhone: 'Cell phone',
  alternativeContactNumber: 'Alternative contact number',
  accountsContactName: 'Accounts contact',
  accountsContactEmail: 'Accounts email',
  emergencyContactName: 'Emergency contact',
  emergencyContactRelationship: 'Emergency contact relationship',
  emergencyContactCellPhone: 'Emergency contact cell phone',
  boothSize: 'Stand size',
  boothType: 'Stand type',
  boothPositionRequest: 'Stand position request',
  adjacentBoothRequested: 'Next to another vendor',
  adjacentBoothVendorName: 'Vendor you want to be next to',
  specialDisplayRequirements: 'Special display requirements',
  tableCount: 'Tables',
  chairCount: 'Chairs',
  powerRequired: 'Electricity needed',
  electricalOutletsRequired: 'Power outlets',
  electricalEquipmentEntries: 'Electrical equipment',
  waterRequired: 'Water needed',
  waterIntendedUse: 'What the water is for',
  wastewaterDrainageRequired: 'Drainage needed',
  wastewaterDrainageDetails: 'Drainage details',
  staffCount: 'Number of staff',
  staffCountSetupDay: 'Staff on set-up day',
  staffCountDay1: 'Staff on show day 1',
  staffCountDay2: 'Staff on show day 2',
  staffCountDay3: 'Staff on show day 3',
  staffCountBreakdownDay: 'Staff on breakdown day',
  setupDay: 'Set-up day',
  setupSlot: 'Set-up time',
  vehicles: 'Vehicles',
  loadOutSlot: 'Load-out time',
  storageRiskAcknowledged: 'Storage risk acknowledged',
  marketingPermission: 'Permission to promote your business',
  bio: 'Short description',
  website: 'Website',
  facebookHandle: 'Facebook',
  instagramHandle: 'Instagram',
  tiktokHandle: 'TikTok',
  youtubeHandle: 'YouTube',
  otherSocialMediaHandle: 'Other social media',
  marketingAssets: 'Photos',
  wasteTypes: 'Waste you will produce',
  wasteTypesOther: 'Waste (other)',
  paymentMethodsAccepted: 'Payment methods offered at stand',
  publicLiabilityInsurancePolicyNumber: 'Public liability policy number',
  productLiabilityInsurancePolicyNumber: 'Product liability policy number',
  foodVendorCertifications: 'Food certificates',
  foodHandlingCertificateNumber: 'Food handling certificate number',
  foodHealthTradingDocumentation: 'Health and trading documents',
  bringsGasEquipment: 'Bringing gas, open-flame or heat-producing equipment',
  gasEquipmentEntries: 'Gas equipment you will bring',
};

const ASSET_LABELS: Readonly<Record<string, string>> = {
  logo: 'Logo',
  'product-photo-1': 'Product photo 1',
  'product-photo-2': 'Product photo 2',
  'product-photo-3': 'Product photo 3',
};

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Stored slug to the words the form shows, for the single-choice fields. */
function singleChoiceLabel(key: string, value: string): string {
  switch (key) {
    case 'boothSize':
      return VENDOR_STAND_SIZE_OPTIONS.find((o) => o.value === value)?.label ?? humanise(value);
    case 'boothType':
      return getBoothTypeLabel(value) ?? humanise(value);
    case 'businessEntityType':
      return ENTITY_TYPE_LABELS[value] ?? humanise(value);
    case 'marketingPermission':
      return MARKETING_PERMISSION_OPTIONS.find((o) => o.value === value)?.label ?? humanise(value);
    case 'setupDay':
      return VENDOR_SETUP_DAYS.find((d) => d.value === value)?.label ?? humanise(value);
    case 'setupSlot':
      return setupSlotLabel(value);
    default:
      return value;
  }
}

/** Stored slugs to the words the form shows, for the multi-choice fields. */
function multiChoiceLabels(key: string, items: readonly string[]): string {
  const table: Readonly<Record<string, string>> | null =
    key === 'wasteTypes'
      ? WASTE_TYPE_LABELS
      : key === 'paymentMethodsAccepted'
        ? PAYMENT_METHOD_LABELS
        : key === 'foodVendorCertifications'
          ? FOOD_CERTIFICATION_LABELS
          : null;
  if (key === 'vendorCategory') return vendorCategoryLabels(items);
  return items.map((item) => table?.[item] ?? humanise(item)).join(', ');
}

/** The answer as one line of text, or '' when the field is unanswered. */
function describeValue(key: string, value: unknown): string {
  if (key === 'physicalAddressParts' || key === 'postalAddressParts') {
    const parts = parseVendorAddressParts(value);
    return parts === null ? '' : composeVendorAddress(parts).split('\n').join(', ');
  }
  if (typeof value === 'boolean') return value ? 'Yes' : '';
  if (typeof value === 'string') {
    const text = value.trim();
    // The Yes/No questions store 'true' / 'false'.
    if (text === 'true') return 'Yes';
    if (text === 'false') return 'No';
    return singleChoiceLabel(key, text);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '';
    if (value.every((item) => typeof item === 'string')) return multiChoiceLabels(key, value);
    return plural(value.length, key === 'vehicles' ? 'vehicle' : 'item');
  }
  if (value !== null && typeof value === 'object') {
    const uploaded = Object.entries(value as Record<string, { fileName?: string } | null>)
      .filter(([, asset]) => asset !== null)
      .map(([slot, asset]) => `${ASSET_LABELS[slot] ?? slot}: ${asset?.fileName ?? 'uploaded'}`);
    return uploaded.join(', ');
  }
  return '';
}

export function buildVendorReviewGroups(state: VendorRegisterFormState): VendorReviewGroup[] {
  const values = state as unknown as Record<string, unknown>; // read-only lookup by field key
  const groups: VendorReviewGroup[] = [];
  VENDOR_REGISTER_STEPS.forEach((step, stepIndex) => {
    if (PAGES_WITHOUT_ANSWERS.includes(step.id) || !isVendorRegisterStepShown(stepIndex, state)) return;
    const rows: VendorReviewRow[] = [];
    for (const fieldKey of step.fieldKeys) {
      const label = FIELD_LABELS[fieldKey];
      if (!label) continue;
      // A postal address hidden by "same as physical" is not an answer, whatever it still holds.
      if (fieldKey === 'postalAddressParts' && !isPostalAddressFieldApplicable(state)) continue;
      const value = describeValue(fieldKey, values[fieldKey]);
      if (value !== '') rows.push({ fieldKey, label, value });
    }
    groups.push({ stepIndex, stepId: step.id, title: step.title, rows });
  });
  return groups;
}
