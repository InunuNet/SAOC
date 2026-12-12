/**
 * `vendorSubmissions/{id}` document shape — 2027 National Orchid Show vendor registration.
 * See contracts/golden/vendor-f4-submissions-model/README.md for the field-by-field
 * verification against the source form and every judgement call recorded here.
 *
 * Pure, side-effect-free construction module — no Firebase Admin SDK, no Firestore read or
 * write, no network. Mirrors the pattern established by lib/buyers.ts (ticketing-f5-buyers).
 * Time is always injected via a `now` argument, never read from Date.now() inside these
 * builders.
 *
 * ZERO authorization meaning: nothing in this module grants a capability, admin surface
 * access, or role based on a vendorSubmissions document or its status. Do not import
 * lib/admin-auth.ts or lib/admin-roles.ts here.
 */

import { isKnownCountry } from './countries.ts';
import { isValidPhone, phoneProblemMessage } from './phone.ts';
import {
  composeVendorAddress,
  isVendorInSouthAfrica,
  parseVendorAddressParts,
  trimVendorAddressParts,
  validateVendorAddressParts,
  type VendorAddressParts,
} from './vendor-address.ts';
import { duplicateSummary } from './vendor-category-duplicates.ts';
import { stripUndefinedProperties } from './firestore-write-safety.ts';
import { HOSTNAME_EMAIL_PATTERN } from './single-email-address.ts';
import { capCountError } from './vendor-stand-extras-caps.ts';
import { GAS_ANSWER_REQUIRED_ERROR, GAS_ROWS_REQUIRED_ERROR } from './vendor-gas-answer.ts';
import { isStaffCount, STAFF_COUNT_ERROR, STAFF_COUNT_REQUIRED_ERROR } from './vendor-staff-count.ts';
import { setupChoiceErrors } from './vendor-setup-slots.ts';
import { storedVehicleRows, validateVehicleEntries } from './vendor-vehicles.ts';
import { FIELD_MAX_LENGTHS } from './vendor-field-limits.ts';
import {
  BIO_WORD_COUNT_ERROR,
  isBioWordCountInBounds,
} from './vendor-bio.ts';
import type {
  VendorBoothType,
  VendorBusinessEntityType,
  VendorCategory,
  VendorElectricalEquipmentEntry,
  VendorFoodCertification,
  VendorGasEquipmentEntry,
  VendorLivePlantType,
  VendorMarketingPermission,
  VendorPaymentMethod,
  VendorRegistrationBoothSize,
  VendorSubmission,
  VendorVehicleType,
  VendorWasteType,
} from '@/types/index';

export const VENDOR_SUBMISSIONS_COLLECTION = 'vendorSubmissions';

// M2 F13 (vendor-gated-registration-flow) — replaced (not widened) with the 26 Aug source
// doc's 14-item list, byte-identical in value and order to VENDOR_APPLICATION_CATEGORIES in
// lib/vendor-applications.ts -- see contracts/golden/vendor-gated-registration-flow-m2/
// README.md "Reconciling the two category lists." No 'other' member.
const VENDOR_CATEGORIES: readonly VendorCategory[] = [
  'orchids',
  'cites-listed-plants',
  'indoor-plants',
  'succulents',
  'rare-plants',
  'exotic-plants',
  'indigenous-plants',
  'orchid-growing-supplies',
  'greenhouse-hardware-infrastructure',
  'fertilisers-growing-media',
  'books-publications',
  'art',
  'ceramics',
  'food-beverage-retailer',
];

// F4 (vendor-registration-form-rebuild) — 'standard' renamed to 'standard-in-row', 'no-preference'
// added. See contract-f4.yaml.
const VENDOR_BOOTH_TYPES: readonly VendorBoothType[] = [
  'standard-in-row',
  'corner',
  'end-of-row',
  'no-preference',
];

const VENDOR_PAYMENT_METHODS: readonly VendorPaymentMethod[] = [
  'cash',
  'card',
  'eft',
  'not-applicable',
];

// F1 (vendor-registration-form-rebuild) — five new closed-set constants, mirroring
// VENDOR_CATEGORIES/VENDOR_BOOTH_TYPES/VENDOR_PAYMENT_METHODS exactly. See contract-f1.yaml.
const VENDOR_BUSINESS_ENTITY_TYPES: readonly VendorBusinessEntityType[] = [
  'company',
  'close-corporation',
  'sole-proprietor',
  'partnership',
  'individual',
  'other',
];

const VENDOR_LIVE_PLANT_TYPES: readonly VendorLivePlantType[] = [
  'orchids',
  'other-plants',
  'bulbs-tubers',
  'seeds',
  'cut-flowers',
  'tissue-culture',
  'other',
];

const VENDOR_VEHICLE_TYPES: readonly VendorVehicleType[] = [
  'car',
  'suv-bakkie',
  'panel-van',
  'delivery-van',
  'truck',
  'trailer',
  'other',
];

const VENDOR_WASTE_TYPES: readonly VendorWasteType[] = [
  'general',
  'cardboard-packaging',
  'plant-material',
  'food-waste',
  'wastewater',
  'other',
];

const VENDOR_PRODUCT_LIABILITY_INSURANCE_STATUSES: readonly string[] = [
  'yes',
  'no',
  'not-applicable',
];

// M2 F14/F15 (vendor-gated-registration-flow) -- new closed-set constants, mirroring
// VENDOR_CATEGORIES/VENDOR_BOOTH_TYPES's shape exactly. See the M2 golden README and the F14
// fixture (canonical name/shape spec).
const VENDOR_REGISTRATION_BOOTH_SIZES: readonly VendorRegistrationBoothSize[] = [
  'single',
  'double',
  'triple',
];

const VENDOR_FOOD_CERTIFICATIONS: readonly VendorFoodCertification[] = [
  'mobile-coa',
  'perishable-foodstuff-licence',
  'hawker-informal-trading-permit',
  'mobile-gas-compliance-certificate',
  'fire-safety-compliance',
  'vehicle-fitness-certificate',
];

const VENDOR_MARKETING_PERMISSIONS: readonly VendorMarketingPermission[] = ['full', 'listing-only'];

// M2 F15 -- the bio's 20-100 word rule lives in lib/vendor-bio.ts, shared with the form.

// Exported (not just module-private) so lib/vendor-applications.ts (mission
// vendor-gated-registration-flow F1) can reuse the exact same patterns for its own
// contactEmail/contactCellPhone validation, rather than redefining them -- see that module's
// header comment.
export const EMAIL_PATTERN = HOSTNAME_EMAIL_PATTERN;

// Mirrors the golden's field -> maxLength table (contracts/golden/vendor-form-maxlength-and-
// phone-pattern-f1/README.md). Independent of the client's VendorFormField maxLength props --
// a direct POST bypassing the browser must be rejected the same way a truncated keystroke is.

// M2 F15 -- per-row string maxLengths for the two repeating equipment tables. Kept as a
// separate, smaller table rather than folded into FIELD_MAX_LENGTHS above, since these apply
// to nested row fields, not top-level VendorSubmission keys.
const ELECTRICAL_EQUIPMENT_ENTRY_MAX_LENGTHS = { equipment: 200, wattage: 50, runningTimePerDay: 100 };
const GAS_EQUIPMENT_ENTRY_MAX_LENGTHS = { equipmentType: 200, gasType: 100, cylinderSize: 100 };
const MAX_EQUIPMENT_ENTRIES = 20; // engineering ceiling against a pathologically large array post

// Caller-supplied subset of VendorSubmission — id/status/submittedAt are structurally
// absent, not merely optional, so a caller cannot smuggle a self-approved status or a
// backdated submittedAt through the type system (see A5/the golden README).
export type VendorSubmissionDraft = Omit<
  VendorSubmission,
  | 'id'
  | 'status'
  | 'submittedAt'
  | 'applicationId'
  | 'approvalSource'
  | 'approvedAt'
  | 'standPaymentLinkEmailFailedAt'
  | 'contactEmailMismatch'
>;

/**
 * Fail-fast validation of a raw, untyped payload (an HTTP request body arrives as
 * `unknown` regardless of what a TypeScript signature elsewhere claims). Collects every
 * violation instead of returning on the first — never sanitizes or reformats a value, only
 * accepts or rejects it as-is.
 */
export function validateVendorSubmissionInput(input: unknown): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (typeof input !== 'object' || input === null) {
    return { valid: false, errors: ['input must be an object'] };
  }
  const record = input as Record<string, unknown>;

  requireNonEmptyString(record, 'businessName', errors, FIELD_MAX_LENGTHS.businessName);
  requireNonEmptyString(record, 'contactPersonName', errors, FIELD_MAX_LENGTHS.contactPersonName);
  requireNonEmptyString(record, 'contactCellPhone', errors, FIELD_MAX_LENGTHS.contactCellPhone);
  requireNonEmptyString(record, 'contactEmail', errors, FIELD_MAX_LENGTHS.contactEmail);
  requireNonEmptyString(
    record,
    'productDescription',
    errors,
    FIELD_MAX_LENGTHS.productDescription,
  );
  // F2 (vendor-registration-form-rebuild) — tightened from optional to required in the same
  // deploy as the UI that collects them; see contract-f2.yaml's deploy-safety sequencing rule.
  if (record.physicalAddressParts === undefined) {
    requireNonEmptyString(record, 'physicalAddress', errors, FIELD_MAX_LENGTHS.physicalAddress);
  }
  validateAddressPartsInput(record, errors);
  requireNonEmptyString(
    record,
    'emergencyContactName',
    errors,
    FIELD_MAX_LENGTHS.emergencyContactName,
  );
  requireNonEmptyString(
    record,
    'emergencyContactCellPhone',
    errors,
    FIELD_MAX_LENGTHS.emergencyContactCellPhone,
  );

  if (
    typeof record.contactEmail === 'string' &&
    record.contactEmail.length > 0 &&
    !EMAIL_PATTERN.test(record.contactEmail)
  ) {
    errors.push('contactEmail must be a valid email address');
  }

  if (
    typeof record.contactCellPhone === 'string' &&
    record.contactCellPhone.length > 0 &&
    !isValidPhone(record.contactCellPhone)
  ) {
    errors.push(phoneProblemMessage('contactCellPhone', record.contactCellPhone));
    errors.push('contactCellPhone must be a valid phone number');
  }

  validateVendorCategory(record.vendorCategory, errors);
  validateBoothType(record.boothType, errors);
  validatePaymentMethodsAccepted(record.paymentMethodsAccepted, errors);

  // F1 (vendor-registration-form-rebuild) — five new closed-union validators.
  validateBusinessEntityType(record.businessEntityType, errors);
  validateLivePlantTypes(record.livePlantTypes, errors);
  validateVehicleType(record.vehicleType, errors);
  validateWasteTypes(record.wasteTypes, errors);
  validateProductLiabilityInsuranceStatus(record.productLiabilityInsuranceStatus, errors);

  // M2 F15 (vendor-gated-registration-flow) -- tightened from required to optional; see
  // types/index.ts's own flagged judgement-call comment on VendorSubmission.boothCount.
  validateOptionalNonNegativeInteger(record.boothCount, 'boothCount', errors);
  validateOptionalNonNegativeInteger(record.tableCount, 'tableCount', errors);
  validateOptionalNonNegativeInteger(record.chairCount, 'chairCount', errors);
  validateExtrasWithinStandCaps(record, errors);
  validateOptionalNonNegativeInteger(record.staffPerDay, 'staffPerDay', errors);

  // F1 (vendor-registration-form-rebuild) — new optional numeric fields.
  validateOptionalNonNegativeInteger(
    record.electricalOutletsRequired,
    'electricalOutletsRequired',
    errors,
  );
  validateOptionalNonNegativeInteger(record.gasCylinderCount, 'gasCylinderCount', errors);
  if (record.staffCount === undefined || record.staffCount === null) {
    errors.push(STAFF_COUNT_REQUIRED_ERROR);
  } else if (!isStaffCount(record.staffCount)) {
    errors.push(STAFF_COUNT_ERROR);
  }
  validateOptionalNonNegativeInteger(record.staffCountSetupDay, 'staffCountSetupDay', errors);
  validateOptionalNonNegativeInteger(record.staffCountDay1, 'staffCountDay1', errors);
  validateOptionalNonNegativeInteger(record.staffCountDay2, 'staffCountDay2', errors);
  validateOptionalNonNegativeInteger(record.staffCountDay3, 'staffCountDay3', errors);
  validateOptionalNonNegativeInteger(
    record.staffCountBreakdownDay,
    'staffCountBreakdownDay',
    errors,
  );
  validateOptionalNonNegativeInteger(
    record.exhibitorPassesCount,
    'exhibitorPassesCount',
    errors,
  );

  validateOptionalStringMaxLength(record, 'tradingName', errors, FIELD_MAX_LENGTHS.tradingName);
  validateOptionalStringMaxLength(record, 'cipcNumber', errors, FIELD_MAX_LENGTHS.cipcNumber);
  validateOptionalStringMaxLength(record, 'vatNumber', errors, FIELD_MAX_LENGTHS.vatNumber);
  validateOptionalStringMaxLength(record, 'website', errors, FIELD_MAX_LENGTHS.website);
  validateOptionalStringMaxLength(
    record,
    'socialMediaHandle',
    errors,
    FIELD_MAX_LENGTHS.socialMediaHandle,
  );
  validateOptionalStringMaxLength(
    record,
    'phytosanitaryPermitNumber',
    errors,
    FIELD_MAX_LENGTHS.phytosanitaryPermitNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'citesPermitNumber',
    errors,
    FIELD_MAX_LENGTHS.citesPermitNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'foodHandlingCertificateNumber',
    errors,
    FIELD_MAX_LENGTHS.foodHandlingCertificateNumber,
  );
  validateOptionalStringMaxLength(record, 'foodItemList', errors, FIELD_MAX_LENGTHS.foodItemList);
  validateOptionalStringMaxLength(
    record,
    'electricalLoad',
    errors,
    FIELD_MAX_LENGTHS.electricalLoad,
  );
  validateOptionalStringMaxLength(
    record,
    'vehicleRegistrations',
    errors,
    FIELD_MAX_LENGTHS.vehicleRegistrations,
  );
  validateOptionalStringMaxLength(record, 'loadInSlot', errors, FIELD_MAX_LENGTHS.loadInSlot);
  validateOptionalStringMaxLength(record, 'loadOutSlot', errors, FIELD_MAX_LENGTHS.loadOutSlot);
  validateOptionalStringMaxLength(record, 'bio', errors, FIELD_MAX_LENGTHS.bio);
  validateBioWordCount(record.bio, errors);
  validateOptionalStringMaxLength(
    record,
    'paymentReference',
    errors,
    FIELD_MAX_LENGTHS.paymentReference,
  );

  // M2 F13 (vendor-gated-registration-flow) — vendorCategoryOther deprecated in place (no
  // 'Other' vendorCategory member remains to gate it); validateVendorSubmissionInput stops
  // checking it. See contracts/golden/vendor-gated-registration-flow-m2/README.md
  // "Deprecate-in-place, never delete."

  // F1 (vendor-registration-form-rebuild) — new optional string fields.
  validateOptionalStringMaxLength(
    record,
    'businessEntityTypeOther',
    errors,
    FIELD_MAX_LENGTHS.businessEntityTypeOther,
  );
  validateOptionalStringMaxLength(
    record,
    'countryOfBusinessRegistration',
    errors,
    FIELD_MAX_LENGTHS.countryOfBusinessRegistration,
  );
  validateOptionalCountryOfBusinessRegistration(record.countryOfBusinessRegistration, errors);
  validateOptionalStringMaxLength(
    record,
    'postalAddress',
    errors,
    FIELD_MAX_LENGTHS.postalAddress,
  );
  validateOptionalStringMaxLength(
    record,
    'contactPosition',
    errors,
    FIELD_MAX_LENGTHS.contactPosition,
  );
  validateOptionalStringMaxLength(
    record,
    'alternativeContactNumber',
    errors,
    FIELD_MAX_LENGTHS.alternativeContactNumber,
  );
  validateOptionalPhone(record, 'alternativeContactNumber', errors);
  validateOptionalStringMaxLength(
    record,
    'accountsContactName',
    errors,
    FIELD_MAX_LENGTHS.accountsContactName,
  );
  validateOptionalStringMaxLength(
    record,
    'accountsContactEmail',
    errors,
    FIELD_MAX_LENGTHS.accountsContactEmail,
  );
  validateOptionalPattern(
    record,
    'accountsContactEmail',
    errors,
    EMAIL_PATTERN,
    'accountsContactEmail must be a valid email address',
  );
  validateOptionalStringMaxLength(
    record,
    'emergencyContactRelationship',
    errors,
    FIELD_MAX_LENGTHS.emergencyContactRelationship,
  );
  validateOptionalPhone(record, 'emergencyContactCellPhone', errors);
  validateOptionalStringMaxLength(
    record,
    'livePlantTypesOther',
    errors,
    FIELD_MAX_LENGTHS.livePlantTypesOther,
  );
  validateOptionalStringMaxLength(
    record,
    'importCountryOfOrigin',
    errors,
    FIELD_MAX_LENGTHS.importCountryOfOrigin,
  );
  validateOptionalStringMaxLength(
    record,
    'foodHealthTradingDocumentation',
    errors,
    FIELD_MAX_LENGTHS.foodHealthTradingDocumentation,
  );
  validateOptionalStringMaxLength(
    record,
    'boothPositionRequest',
    errors,
    FIELD_MAX_LENGTHS.boothPositionRequest,
  );
  validateOptionalStringMaxLength(
    record,
    'adjacentBoothVendorName',
    errors,
    FIELD_MAX_LENGTHS.adjacentBoothVendorName,
  );
  validateOptionalStringMaxLength(
    record,
    'specialDisplayRequirements',
    errors,
    FIELD_MAX_LENGTHS.specialDisplayRequirements,
  );
  validateOptionalStringMaxLength(
    record,
    'electricalEquipmentList',
    errors,
    FIELD_MAX_LENGTHS.electricalEquipmentList,
  );
  validateOptionalStringMaxLength(
    record,
    'electricalEquipmentContinuousDetails',
    errors,
    FIELD_MAX_LENGTHS.electricalEquipmentContinuousDetails,
  );
  validateOptionalStringMaxLength(
    record,
    'waterIntendedUse',
    errors,
    FIELD_MAX_LENGTHS.waterIntendedUse,
  );
  validateOptionalStringMaxLength(
    record,
    'wastewaterDrainageDetails',
    errors,
    FIELD_MAX_LENGTHS.wastewaterDrainageDetails,
  );
  validateOptionalStringMaxLength(
    record,
    'gasEquipmentType',
    errors,
    FIELD_MAX_LENGTHS.gasEquipmentType,
  );
  validateOptionalStringMaxLength(record, 'gasFuelType', errors, FIELD_MAX_LENGTHS.gasFuelType);
  validateOptionalStringMaxLength(
    record,
    'gasCylinderSize',
    errors,
    FIELD_MAX_LENGTHS.gasCylinderSize,
  );
  validateOptionalStringMaxLength(
    record,
    'gasSafetyInformation',
    errors,
    FIELD_MAX_LENGTHS.gasSafetyInformation,
  );
  validateOptionalStringMaxLength(
    record,
    'vehicleTypeOther',
    errors,
    FIELD_MAX_LENGTHS.vehicleTypeOther,
  );
  validateOptionalStringMaxLength(record, 'vehicleHeight', errors, FIELD_MAX_LENGTHS.vehicleHeight);
  validateOptionalStringMaxLength(record, 'vehicleLength', errors, FIELD_MAX_LENGTHS.vehicleLength);
  validateOptionalStringMaxLength(
    record,
    'wasteTypesOther',
    errors,
    FIELD_MAX_LENGTHS.wasteTypesOther,
  );
  validateOptionalStringMaxLength(
    record,
    'specialWasteRequirements',
    errors,
    FIELD_MAX_LENGTHS.specialWasteRequirements,
  );

  if (typeof record.powerRequired !== 'boolean') {
    errors.push('powerRequired is required and must be a boolean');
  }

  if (record.termsAccepted !== true) {
    errors.push('termsAccepted must be true');
  }

  // F1 (vendor-registration-form-rebuild) — new optional boolean fields.
  validateOptionalBoolean(record, 'tradingNameSameAsBusiness', errors);
  validateOptionalBoolean(record, 'vatRegistered', errors);
  validateOptionalBoolean(record, 'postalAddressSameAsPhysical', errors);
  validateOptionalBoolean(record, 'sellsLivePlants', errors);
  validateOptionalBoolean(record, 'plantsImportedForEvent', errors);
  validateOptionalBoolean(record, 'citesListedSpecies', errors);
  validateOptionalBoolean(record, 'adjacentBoothRequested', errors);
  validateOptionalBoolean(record, 'electricalEquipmentContinuousOperation', errors);
  validateOptionalBoolean(record, 'wastewaterDrainageRequired', errors);
  validateOptionalBoolean(record, 'waterRequired', errors);
  validateOptionalBoolean(record, 'gasOrHeatEquipmentUsed', errors);
  validateOptionalBoolean(record, 'foodPreparationOnSite', errors);
  validateOptionalBoolean(record, 'foodCookingOnSite', errors);
  validateOptionalBoolean(record, 'exhibitorPassesRequired', errors);
  validateOptionalBoolean(record, 'trailerAttached', errors);
  validateOptionalBoolean(record, 'storageRiskAcknowledged', errors);
  validateOptionalBoolean(record, 'hasPublicLiabilityInsurance', errors);

  // M2 F14/F15 (vendor-gated-registration-flow) -- new field validation. See the M2 golden
  // README and the F14 fixture (canonical name/shape spec).
  validateOptionalStringMaxLength(record, 'facebookHandle', errors, FIELD_MAX_LENGTHS.facebookHandle);
  validateOptionalStringMaxLength(record, 'instagramHandle', errors, FIELD_MAX_LENGTHS.instagramHandle);
  validateOptionalStringMaxLength(record, 'tiktokHandle', errors, FIELD_MAX_LENGTHS.tiktokHandle);
  validateOptionalStringMaxLength(record, 'youtubeHandle', errors, FIELD_MAX_LENGTHS.youtubeHandle);
  validateOptionalStringMaxLength(
    record,
    'otherSocialMediaHandle',
    errors,
    FIELD_MAX_LENGTHS.otherSocialMediaHandle,
  );

  validateBoothSize(record.boothSize, errors);

  validateOptionalStringMaxLength(
    record,
    'carRegistrationNumber',
    errors,
    FIELD_MAX_LENGTHS.carRegistrationNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'suvBakkieRegistrationNumber',
    errors,
    FIELD_MAX_LENGTHS.suvBakkieRegistrationNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'panelVanRegistrationNumber',
    errors,
    FIELD_MAX_LENGTHS.panelVanRegistrationNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'deliveryVanRegistrationNumber',
    errors,
    FIELD_MAX_LENGTHS.deliveryVanRegistrationNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'truckRegistrationNumber',
    errors,
    FIELD_MAX_LENGTHS.truckRegistrationNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'trailerRegistrationNumber',
    errors,
    FIELD_MAX_LENGTHS.trailerRegistrationNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'otherVehicleRegistrationNumber',
    errors,
    FIELD_MAX_LENGTHS.otherVehicleRegistrationNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'otherVehicleDescription',
    errors,
    FIELD_MAX_LENGTHS.otherVehicleDescription,
  );
  // Round 1 F5 -- the legacy vehicle and loadInSlot checks above stay so a direct legacy POST
  // is unchanged; the form now sends the vehicle rows and the set-up choice below.
  errors.push(...setupChoiceErrors(record.setupDay, record.setupSlot));
  errors.push(...validateVehicleEntries(record.vehicles));

  validateElectricalEquipmentEntries(record.electricalEquipmentEntries, errors);
  validateGasEquipmentEntries(record.gasEquipmentEntries, errors);
  validateGasAnswer(record, errors);

  validateOptionalStringMaxLength(
    record,
    'publicLiabilityInsurancePolicyNumber',
    errors,
    FIELD_MAX_LENGTHS.publicLiabilityInsurancePolicyNumber,
  );
  validateOptionalStringMaxLength(
    record,
    'productLiabilityInsurancePolicyNumber',
    errors,
    FIELD_MAX_LENGTHS.productLiabilityInsurancePolicyNumber,
  );

  validateFoodVendorCertifications(record.foodVendorCertifications, errors);
  validateMarketingPermission(record.marketingPermission, errors);

  if (typeof record.signatureFullName !== 'string' || record.signatureFullName.trim() === '') {
    errors.push('signatureFullName is required and must be a non-empty string');
  } else if (record.signatureFullName.length > FIELD_MAX_LENGTHS.signatureFullName) {
    errors.push(
      `signatureFullName must be at most ${FIELD_MAX_LENGTHS.signatureFullName} characters`,
    );
  }

  return { valid: errors.length === 0, errors };
}

// M2 F15 -- word-count, not character-count. A word is a maximal run of non-whitespace
// characters; the bound applies only once a non-empty bio is actually supplied -- an omitted
// bio must stay accepted (bio remains optional).
function validateBioWordCount(value: unknown, errors: string[]): void {
  if (typeof value !== 'string' || value.trim() === '') {
    return;
  }
  if (!isBioWordCountInBounds(value)) {
    errors.push(BIO_WORD_COUNT_ERROR);
  }
}

/**
 * The standard address parts the form sends beside the composed strings. Optional on the wire
 * (older callers send only the strings), but when present they must be well-formed and obey the
 * same rules as the form: the physical address needs a street, a suburb or city, and (South
 * Africa) a 4-digit postal code; the postal address is optional.
 */
function validateAddressPartsInput(record: Record<string, unknown>, errors: string[]): void {
  const inSouthAfrica = isVendorInSouthAfrica(record.countryOfBusinessRegistration);
  const checks = [
    { prefix: 'physicalAddress', required: true },
    { prefix: 'postalAddress', required: false },
  ] as const;
  for (const { prefix, required } of checks) {
    const raw = record[`${prefix}Parts`];
    if (raw === undefined) continue;
    const parts = parseVendorAddressParts(raw);
    if (parts === null) {
      errors.push(`${prefix}Parts is invalid`);
      continue;
    }
    if (prefix === 'postalAddress' && record.postalAddressSameAsPhysical === true) continue;
    errors.push(...validateVendorAddressParts(prefix, parts, { inSouthAfrica, required }));
  }
}

/** The composed address string for a parts value that already passed validation. */
function composedFromParts(raw: unknown): string | undefined {
  const parts = parseVendorAddressParts(raw);
  return parts === null ? undefined : composeVendorAddress(parts);
}

/** The parts as stored: trimmed, or undefined (stripped before the write) when none were sent. */
function storedParts(raw: unknown): VendorAddressParts | undefined {
  const parts = parseVendorAddressParts(raw);
  return parts === null ? undefined : trimVendorAddressParts(parts);
}

/** The postal address string: composed from parts when sent, blank meaning none. */
function postalAddressString(input: VendorSubmissionDraft): string | undefined {
  if (input.postalAddressSameAsPhysical === true) return input.postalAddress;
  const composed = composedFromParts(input.postalAddressParts);
  if (composed === undefined) return input.postalAddress;
  return composed === '' ? undefined : composed;
}

// M2 (vendor-gated-registration-flow) fix pass, 2026-09-01 -- the UI (VendorBoothFieldset.tsx)
// marks boothSize required, but the validator left it optional, so a direct API call could
// omit it entirely. Tightened to required here, the same deploy-safety move F2 already made
// for physicalAddress (see that field's own comment above): the type stays optional
// (deprecate-in-place -- pre-M2 documents that predate this field must still parse), only the
// validator's acceptance of NEW submissions is tightened.
function validateBoothSize(value: unknown, errors: string[]): void {
  if (value === undefined) {
    errors.push('boothSize is required');
    return;
  }
  if (!VENDOR_REGISTRATION_BOOTH_SIZES.includes(value as VendorRegistrationBoothSize)) {
    errors.push(`boothSize is invalid: ${String(value)}`);
  }
}

function validateElectricalEquipmentEntries(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('electricalEquipmentEntries must be an array');
    return;
  }
  if (value.length > MAX_EQUIPMENT_ENTRIES) {
    errors.push(`electricalEquipmentEntries must contain at most ${MAX_EQUIPMENT_ENTRIES} rows`);
    return;
  }
  value.forEach((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      errors.push(`electricalEquipmentEntries[${index}] must be an object`);
      return;
    }
    const row = entry as Record<string, unknown>;
    requireNonEmptyString(
      row,
      'equipment',
      errors,
      ELECTRICAL_EQUIPMENT_ENTRY_MAX_LENGTHS.equipment,
    );
    validatePositiveInteger(row.quantity, 'quantity', errors);
    requireNonEmptyString(row, 'wattage', errors, ELECTRICAL_EQUIPMENT_ENTRY_MAX_LENGTHS.wattage);
    requireNonEmptyString(
      row,
      'runningTimePerDay',
      errors,
      ELECTRICAL_EQUIPMENT_ENTRY_MAX_LENGTHS.runningTimePerDay,
    );
  });
}

function validateGasEquipmentEntries(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('gasEquipmentEntries must be an array');
    return;
  }
  if (value.length > MAX_EQUIPMENT_ENTRIES) {
    errors.push(`gasEquipmentEntries must contain at most ${MAX_EQUIPMENT_ENTRIES} rows`);
    return;
  }
  value.forEach((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      errors.push(`gasEquipmentEntries[${index}] must be an object`);
      return;
    }
    const row = entry as Record<string, unknown>;
    requireNonEmptyString(
      row,
      'equipmentType',
      errors,
      GAS_EQUIPMENT_ENTRY_MAX_LENGTHS.equipmentType,
    );
    requireNonEmptyString(row, 'gasType', errors, GAS_EQUIPMENT_ENTRY_MAX_LENGTHS.gasType);
    requireNonEmptyString(
      row,
      'cylinderSize',
      errors,
      GAS_EQUIPMENT_ENTRY_MAX_LENGTHS.cylinderSize,
    );
    validatePositiveInteger(row.cylinderCount, 'cylinderCount', errors);
  });
}

function validateFoodVendorCertifications(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('foodVendorCertifications must be an array');
    return;
  }
  const invalid = value.filter(
    (entry) => !VENDOR_FOOD_CERTIFICATIONS.includes(entry as VendorFoodCertification),
  );
  if (invalid.length > 0) {
    errors.push(`foodVendorCertifications contains invalid value(s): ${invalid.join(', ')}`);
  }
}

function validateMarketingPermission(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!VENDOR_MARKETING_PERMISSIONS.includes(value as VendorMarketingPermission)) {
    errors.push(`marketingPermission is invalid: ${String(value)}`);
  }
}

function requireNonEmptyString(
  record: Record<string, unknown>,
  field: string,
  errors: string[],
  maxLength?: number,
): void {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    errors.push(`${field} is required and must be a non-empty string`);
    return;
  }
  if (maxLength !== undefined && value.length > maxLength) {
    errors.push(`${field} must be at most ${maxLength} characters`);
  }
}

// Country of business registration is a dropdown over the ISO 3166-1 short names
// (lib/countries.ts), so when present it must be exactly one of them. Non-strings are already
// reported by the max-length check above. Brad, 30 Nov 2026.
function validateOptionalCountryOfBusinessRegistration(value: unknown, errors: string[]): void {
  if (typeof value !== 'string' || value === '') {
    return;
  }
  if (!isKnownCountry(value)) {
    errors.push('countryOfBusinessRegistration must be a country from the list');
  }
}

function validateOptionalStringMaxLength(
  record: Record<string, unknown>,
  field: string,
  errors: string[],
  maxLength: number,
): void {
  const value = record[field];
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'string') {
    errors.push(`${field} must be a string`);
    return;
  }
  if (value.length > maxLength) {
    errors.push(`${field} must be at most ${maxLength} characters`);
  }
}

function validateOptionalPattern(
  record: Record<string, unknown>,
  field: string,
  errors: string[],
  pattern: RegExp,
  message: string,
): void {
  const value = record[field];
  if (typeof value !== 'string' || value.length === 0) {
    return;
  }
  if (!pattern.test(value)) {
    errors.push(message);
  }
}

function validateOptionalPhone(
  record: Record<string, unknown>,
  field: string,
  errors: string[],
): void {
  const value = record[field];
  if (typeof value !== 'string' || value.length === 0) {
    return;
  }
  if (!isValidPhone(value)) {
    errors.push(phoneProblemMessage(field, value));
    errors.push(`${field} must be a valid phone number`);
  }
}

function validateVendorCategory(value: unknown, errors: string[]): void {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push('vendorCategory is required and must be a non-empty array');
    return;
  }
  if (value.length > VENDOR_CATEGORIES.length || new Set(value).size !== value.length) {
    errors.push(`vendorCategory contains invalid value(s): ${duplicateSummary(value)}`);
    return;
  }
  const invalid = value.filter((entry) => !VENDOR_CATEGORIES.includes(entry as VendorCategory));
  if (invalid.length > 0) {
    errors.push(`vendorCategory contains invalid value(s): ${invalid.join(', ')}`);
  }
}

function validateBoothType(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!VENDOR_BOOTH_TYPES.includes(value as VendorBoothType)) {
    errors.push(`boothType is invalid: ${String(value)}`);
  }
}

function validatePaymentMethodsAccepted(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('paymentMethodsAccepted must be an array');
    return;
  }
  const invalid = value.filter(
    (entry) => !VENDOR_PAYMENT_METHODS.includes(entry as VendorPaymentMethod),
  );
  if (invalid.length > 0) {
    errors.push(`paymentMethodsAccepted contains invalid value(s): ${invalid.join(', ')}`);
  }
}

// F1 (vendor-registration-form-rebuild) — five new closed-union validators, mirroring
// validateVendorCategory/validateBoothType/validatePaymentMethodsAccepted's shape exactly.
function validateBusinessEntityType(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!VENDOR_BUSINESS_ENTITY_TYPES.includes(value as VendorBusinessEntityType)) {
    errors.push(`businessEntityType is invalid: ${String(value)}`);
  }
}

function validateLivePlantTypes(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('livePlantTypes must be an array');
    return;
  }
  const invalid = value.filter(
    (entry) => !VENDOR_LIVE_PLANT_TYPES.includes(entry as VendorLivePlantType),
  );
  if (invalid.length > 0) {
    errors.push(`livePlantTypes contains invalid value(s): ${invalid.join(', ')}`);
  }
}

function validateVehicleType(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!VENDOR_VEHICLE_TYPES.includes(value as VendorVehicleType)) {
    errors.push(`vehicleType is invalid: ${String(value)}`);
  }
}

function validateWasteTypes(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push('wasteTypes must be an array');
    return;
  }
  const invalid = value.filter((entry) => !VENDOR_WASTE_TYPES.includes(entry as VendorWasteType));
  if (invalid.length > 0) {
    errors.push(`wasteTypes contains invalid value(s): ${invalid.join(', ')}`);
  }
}

function validateProductLiabilityInsuranceStatus(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!VENDOR_PRODUCT_LIABILITY_INSURANCE_STATUSES.includes(value as string)) {
    errors.push(`productLiabilityInsuranceStatus is invalid: ${String(value)}`);
  }
}

function validatePositiveInteger(value: unknown, field: string, errors: string[]): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    errors.push(`${field} is required and must be a positive integer`);
  }
}

// Tables and chairs are capped by the stand size in the same submission (Single 2/6, Double 3/9,
// Triple 4/12); an unreadable size uses the Triple caps. A count that is not a whole number is
// already reported by validateOptionalNonNegativeInteger.
function validateExtrasWithinStandCaps(record: Record<string, unknown>, errors: string[]): void {
  for (const field of ['tableCount', 'chairCount'] as const) {
    const count = record[field];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) continue;
    const problem = capCountError(field, count, record.boothSize);
    if (problem !== null) errors.push(problem);
  }
}

function validateOptionalNonNegativeInteger(
  value: unknown,
  field: string,
  errors: string[],
  max?: number,
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    errors.push(`${field} must be a non-negative integer`);
    return;
  }
  if (max !== undefined && value > max) {
    errors.push(`${field} must be at most ${max}`);
  }
}

// The Yes/No above the gas table is required, like the staff number. Yes with no rows is refused. No with rows is not an error: the builder drops the rows.
function validateGasAnswer(record: Record<string, unknown>, errors: string[]): void {
  const answer = record.bringsGasEquipment;
  if (answer === undefined || answer === null) {
    errors.push(GAS_ANSWER_REQUIRED_ERROR);
    return;
  }
  if (typeof answer !== 'boolean') {
    errors.push('bringsGasEquipment must be a boolean');
    return;
  }
  const rows = record.gasEquipmentEntries;
  if (answer && !(Array.isArray(rows) && rows.length > 0)) {
    errors.push(GAS_ROWS_REQUIRED_ERROR);
  }
}

function validateOptionalBoolean(
  record: Record<string, unknown>,
  field: string,
  errors: string[],
): void {
  const value = record[field];
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'boolean') {
    errors.push(`${field} must be a boolean`);
  }
}

// M2 follow-up (vendor-gated-registration-flow) -- mirrors how the top-level submission is
// protected: buildVendorSubmission() never spreads `input` field-by-field, it copies only
// named keys. These two do the same one level of nesting down, for the two array-of-object
// fields the top-level field-by-field copy alone can't protect (an array field-by-field copy
// still hands over each row object whole). validateElectricalEquipmentEntries /
// validateGasEquipmentEntries above only inspect these same named keys, so anything already
// past validation is safe to project down to just them -- an unauthenticated caller on the
// public register route must never be able to attach arbitrary extra keys to a row and have
// them written to Firestore. Reject-at-the-boundary, not sanitise-in-the-validator: the
// validators keep checking shape/presence, this is the last, narrowest gate before Firestore.
function sanitizeElectricalEquipmentEntries(
  value: VendorElectricalEquipmentEntry[] | undefined,
): VendorElectricalEquipmentEntry[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value.map((entry) => ({
    equipment: entry.equipment,
    quantity: entry.quantity,
    wattage: entry.wattage,
    runningTimePerDay: entry.runningTimePerDay,
  }));
}

function sanitizeGasEquipmentEntries(
  value: VendorGasEquipmentEntry[] | undefined,
): VendorGasEquipmentEntry[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value.map((entry) => ({
    equipmentType: entry.equipmentType,
    gasType: entry.gasType,
    cylinderSize: entry.cylinderSize,
    cylinderCount: entry.cylinderCount,
  }));
}

/**
 * Builds a `vendorSubmissions/{id}` document (minus the Firestore-assigned `id`). Copies
 * each of the 31 form fields explicitly, field by field — never a `{ ...input }` spread —
 * so that status/submittedAt/id can never survive from a raw, type-system-bypassing input
 * (e.g. a POST body cast through `as any`). `status` is always forced to 'approved' (round 1 F2:
 * automatic approval of the full registration, with `approvalSource` and `approvedAt`) and
 * `submittedAt` to the injected `now`, regardless of anything present on `input`: a public,
 * unauthenticated submitter must never choose their own status or backdate a submission.
 */
export function buildVendorSubmission(
  input: VendorSubmissionDraft,
  now: Date,
): Omit<VendorSubmission, 'id'> {
  // Optional fields genuinely absent from `input` are copied above as own properties with
  // value `undefined` (by design -- see the field-by-field-copy rationale above). Stripped
  // here, at the builder boundary, before the object can reach a Firestore write call: the
  // Admin SDK throws synchronously on an `undefined` own-property value. See
  // lib/firestore-write-safety.ts and contracts/golden/firestore-undefined-write-safety/
  // README.md.
  return stripUndefinedProperties({
    businessName: input.businessName,
    tradingName: input.tradingName,
    contactPersonName: input.contactPersonName,
    contactCellPhone: input.contactCellPhone,
    contactEmail: input.contactEmail,
    // With parts, the composed string is rebuilt here so the two can never disagree.
    physicalAddress: composedFromParts(input.physicalAddressParts) ?? input.physicalAddress,
    physicalAddressParts: storedParts(input.physicalAddressParts),
    cipcNumber: input.cipcNumber,
    vatNumber: input.vatNumber,
    website: input.website,
    socialMediaHandle: input.socialMediaHandle,
    vendorCategory: input.vendorCategory,
    // M2 F13 (vendor-gated-registration-flow) — vendorCategoryOther is deprecated in place:
    // it stays on VendorSubmission so existing documents stay readable, but it is no longer
    // offered by the form and no longer validated by validateVendorSubmissionInput (A26), so
    // new submissions must not persist it. Copying it here would write an unvalidated,
    // unbounded attacker-supplied string. See contracts/golden/
    // vendor-gated-registration-flow-m2/README.md "Deprecate-in-place, never delete."
    productDescription: input.productDescription,
    phytosanitaryPermitNumber: input.phytosanitaryPermitNumber,
    citesPermitNumber: input.citesPermitNumber,
    foodHandlingCertificateNumber: input.foodHandlingCertificateNumber,
    foodItemList: input.foodItemList,
    boothCount: input.boothCount,
    boothType: input.boothType,
    tableCount: input.tableCount,
    chairCount: input.chairCount,
    powerRequired: input.powerRequired,
    electricalLoad: input.electricalLoad,
    waterRequired: input.waterRequired,
    staffPerDay: input.staffPerDay,
    vehicleRegistrations: input.vehicleRegistrations,
    loadInSlot: input.loadInSlot,
    setupDay: input.setupDay,
    setupSlot: input.setupSlot,
    // Round 1 F5 -- row by row, never a spread; absent stays undefined and is stripped below.
    vehicles: storedVehicleRows(input.vehicles),
    loadOutSlot: input.loadOutSlot,
    bio: typeof input.bio === 'string' && input.bio.trim() === '' ? undefined : input.bio,
    paymentMethodsAccepted: input.paymentMethodsAccepted,
    paymentReference: input.paymentReference,
    termsAccepted: input.termsAccepted,

    // F1 (vendor-registration-form-rebuild) — new fields, copied explicitly field-by-field,
    // never via a `{ ...input }` spread. See contract-f1.yaml.
    tradingNameSameAsBusiness: input.tradingNameSameAsBusiness,
    businessEntityType: input.businessEntityType,
    businessEntityTypeOther: input.businessEntityTypeOther,
    vatRegistered: input.vatRegistered,
    countryOfBusinessRegistration: input.countryOfBusinessRegistration,
    postalAddressSameAsPhysical: input.postalAddressSameAsPhysical,
    postalAddress: postalAddressString(input),
    postalAddressParts:
      input.postalAddressSameAsPhysical === true ? undefined : storedParts(input.postalAddressParts),
    contactPosition: input.contactPosition,
    alternativeContactNumber: input.alternativeContactNumber,
    accountsContactName: input.accountsContactName,
    accountsContactEmail: input.accountsContactEmail,
    emergencyContactName: input.emergencyContactName,
    emergencyContactRelationship: input.emergencyContactRelationship,
    emergencyContactCellPhone: input.emergencyContactCellPhone,
    sellsLivePlants: input.sellsLivePlants,
    livePlantTypes: input.livePlantTypes,
    livePlantTypesOther: input.livePlantTypesOther,
    plantsImportedForEvent: input.plantsImportedForEvent,
    importCountryOfOrigin: input.importCountryOfOrigin,
    citesListedSpecies: input.citesListedSpecies,
    foodHealthTradingDocumentation: input.foodHealthTradingDocumentation,
    boothPositionRequest: input.boothPositionRequest,
    adjacentBoothRequested: input.adjacentBoothRequested,
    adjacentBoothVendorName: input.adjacentBoothVendorName,
    specialDisplayRequirements: input.specialDisplayRequirements,
    electricalOutletsRequired: input.electricalOutletsRequired,
    electricalEquipmentList: input.electricalEquipmentList,
    electricalEquipmentContinuousOperation: input.electricalEquipmentContinuousOperation,
    electricalEquipmentContinuousDetails: input.electricalEquipmentContinuousDetails,
    waterIntendedUse: input.waterIntendedUse,
    wastewaterDrainageRequired: input.wastewaterDrainageRequired,
    wastewaterDrainageDetails: input.wastewaterDrainageDetails,
    gasOrHeatEquipmentUsed: input.gasOrHeatEquipmentUsed,
    gasEquipmentType: input.gasEquipmentType,
    gasFuelType: input.gasFuelType,
    gasCylinderSize: input.gasCylinderSize,
    gasCylinderCount: input.gasCylinderCount,
    gasSafetyInformation: input.gasSafetyInformation,
    foodPreparationOnSite: input.foodPreparationOnSite,
    foodCookingOnSite: input.foodCookingOnSite,
    staffCount: input.staffCount ?? null,
    staffCountSetupDay: input.staffCountSetupDay,
    staffCountDay1: input.staffCountDay1,
    staffCountDay2: input.staffCountDay2,
    staffCountDay3: input.staffCountDay3,
    staffCountBreakdownDay: input.staffCountBreakdownDay,
    exhibitorPassesRequired: input.exhibitorPassesRequired,
    exhibitorPassesCount: input.exhibitorPassesCount,
    vehicleType: input.vehicleType,
    vehicleTypeOther: input.vehicleTypeOther,
    vehicleHeight: input.vehicleHeight,
    vehicleLength: input.vehicleLength,
    trailerAttached: input.trailerAttached,
    storageRiskAcknowledged: input.storageRiskAcknowledged,
    wasteTypes: input.wasteTypes,
    wasteTypesOther: input.wasteTypesOther,
    specialWasteRequirements: input.specialWasteRequirements,
    hasPublicLiabilityInsurance: input.hasPublicLiabilityInsurance,
    productLiabilityInsuranceStatus: input.productLiabilityInsuranceStatus,

    // M2 F14 (vendor-gated-registration-flow) — new fields, copied explicitly field-by-field,
    // never via a `{ ...input }` spread. logoPath/productPhoto1-3Path (+ their UploadedAt
    // fields) are DELIBERATELY absent here -- they are set only by the register route's
    // staged-asset attach step (lib/vendor-staged-marketing-assets.ts), mirroring
    // proofOfPaymentPath's exclusion from this function exactly. See the M2 golden README.
    facebookHandle: input.facebookHandle,
    instagramHandle: input.instagramHandle,
    tiktokHandle: input.tiktokHandle,
    youtubeHandle: input.youtubeHandle,
    otherSocialMediaHandle: input.otherSocialMediaHandle,
    boothSize: input.boothSize,
    electricalEquipmentEntries: sanitizeElectricalEquipmentEntries(
      input.electricalEquipmentEntries,
    ),
    bringsGasEquipment: input.bringsGasEquipment ?? null,
    gasEquipmentEntries:
      input.bringsGasEquipment === false
        ? []
        : sanitizeGasEquipmentEntries(input.gasEquipmentEntries),
    carRegistrationNumber: input.carRegistrationNumber,
    suvBakkieRegistrationNumber: input.suvBakkieRegistrationNumber,
    panelVanRegistrationNumber: input.panelVanRegistrationNumber,
    deliveryVanRegistrationNumber: input.deliveryVanRegistrationNumber,
    truckRegistrationNumber: input.truckRegistrationNumber,
    trailerRegistrationNumber: input.trailerRegistrationNumber,
    otherVehicleRegistrationNumber: input.otherVehicleRegistrationNumber,
    otherVehicleDescription: input.otherVehicleDescription,
    marketingPermission: input.marketingPermission,
    publicLiabilityInsurancePolicyNumber: input.publicLiabilityInsurancePolicyNumber,
    productLiabilityInsurancePolicyNumber: input.productLiabilityInsurancePolicyNumber,
    foodVendorCertifications: input.foodVendorCertifications,
    signatureFullName: input.signatureFullName,

    // Always system-set — never read from `input`, see the function doc comment above.
    // Round 1 (F2): the full registration is approved at creation; only the initial application
    // needs an admin. approvalSource records how, approvedAt is the same instant as submittedAt.
    status: 'approved',
    approvalSource: 'automatic-on-submit',
    approvedAt: now,
    submittedAt: now,
  });
}
