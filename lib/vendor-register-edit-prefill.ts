// Maps a stored vendorSubmissions document back into the registration form's state, so a vendor
// correcting their details sees exactly what they sent. Pure and client-safe: it reads a plain
// object (the serialised stored document) and returns a full VendorRegisterFormState.
// buildVendorRegistrationPayload(mapStoredSubmissionToFormState(doc)) reproduces the stored
// form-owned values (pinned by tests/vendor-registration-edit.test.ts).
import { INITIAL_STATE } from './vendor-register-form-initial-state';
import type {
  VendorElectricalEquipmentEntryFormRow,
  VendorGasEquipmentEntryFormRow,
  VendorRegisterFormState,
  VendorVehicleFormRow,
} from './vendor-register-form-payload';
import {
  EMPTY_VENDOR_ADDRESS,
  parseVendorAddressParts,
  vendorAddressFromLegacyText,
  type VendorAddressParts,
} from './vendor-address';

/**
 * Fields a vendor cannot change once registered: they set what the vendor was charged for
 * (stand size, tables, chairs) or what was checked for safety (gas equipment). Changing them
 * goes through Lee-Ann. The server ignores them on an edit and the form shows them read-only.
 */
export const VENDOR_EDIT_LOCKED_KEYS = [
  'boothSize',
  'tableCount',
  'chairCount',
  'bringsGasEquipment',
  'gasEquipmentEntries',
] as const satisfies readonly (keyof VendorRegisterFormState)[];

export type VendorEditLockedKey = (typeof VENDOR_EDIT_LOCKED_KEYS)[number];

/** Row-cell error names of the locked gas table (the cell messages do not start with the table key). */
const LOCKED_ERROR_PREFIXES: readonly string[] = [...VENDOR_EDIT_LOCKED_KEYS, 'cylinderCount'];

/**
 * Drops validator messages about the locked fields. They keep their stored values and the server
 * puts them back on every edit, so a registration whose stored answer is old or missing (for
 * example a gas question that was never answered) must not stop the vendor correcting anything else.
 */
export function withoutLockedFieldErrors(errors: readonly string[]): string[] {
  return errors.filter((error) => !LOCKED_ERROR_PREFIXES.some((key) => error.startsWith(key)));
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberText(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
}

function yesNo(value: unknown): '' | 'true' | 'false' {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return '';
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
    : [];
}

function addressParts(parts: unknown, legacy: unknown): VendorAddressParts {
  const parsed = parseVendorAddressParts(parts);
  if (parsed) return parsed;
  const legacyText = text(legacy).trim();
  return legacyText === '' ? { ...EMPTY_VENDOR_ADDRESS } : vendorAddressFromLegacyText(legacyText);
}

function electricalRows(value: unknown): VendorElectricalEquipmentEntryFormRow[] {
  return records(value).map((row) => ({
    equipment: text(row.equipment),
    quantity: numberText(row.quantity),
    wattage: text(row.wattage),
    runningTimePerDay: text(row.runningTimePerDay),
  }));
}

function gasRows(value: unknown): VendorGasEquipmentEntryFormRow[] {
  return records(value).map((row) => ({
    equipmentType: text(row.equipmentType),
    gasType: text(row.gasType),
    cylinderSize: text(row.cylinderSize),
    cylinderCount: numberText(row.cylinderCount),
  }));
}

function vehicleRows(value: unknown): VendorVehicleFormRow[] {
  return records(value).map((row) => ({
    registrationNumber: text(row.registrationNumber),
    vehicleType: text(row.vehicleType),
    vehicleTypeOther: text(row.vehicleTypeOther),
  }));
}

export function mapStoredSubmissionToFormState(doc: Record<string, unknown>): VendorRegisterFormState {
  const gasAnswer = yesNo(doc.bringsGasEquipment);
  return {
    ...INITIAL_STATE,
    businessName: text(doc.businessName),
    tradingName: text(doc.tradingName),
    tradingNameSameAsBusiness: doc.tradingNameSameAsBusiness === true,
    businessEntityType: text(doc.businessEntityType),
    businessEntityTypeOther: text(doc.businessEntityTypeOther),
    contactPersonName: text(doc.contactPersonName),
    contactPosition: text(doc.contactPosition),
    contactCellPhone: text(doc.contactCellPhone),
    alternativeContactNumber: text(doc.alternativeContactNumber),
    contactEmail: text(doc.contactEmail),
    accountsContactName: text(doc.accountsContactName),
    accountsContactEmail: text(doc.accountsContactEmail),
    physicalAddressParts: addressParts(doc.physicalAddressParts, doc.physicalAddress),
    postalAddressSameAsPhysical: doc.postalAddressSameAsPhysical === true,
    postalAddressParts: addressParts(doc.postalAddressParts, doc.postalAddress),
    cipcNumber: text(doc.cipcNumber),
    vatRegistered: yesNo(doc.vatRegistered),
    vatNumber: text(doc.vatNumber),
    countryOfBusinessRegistration:
      text(doc.countryOfBusinessRegistration) || INITIAL_STATE.countryOfBusinessRegistration,
    website: text(doc.website),
    emergencyContactName: text(doc.emergencyContactName),
    emergencyContactRelationship: text(doc.emergencyContactRelationship),
    emergencyContactCellPhone: text(doc.emergencyContactCellPhone),
    facebookHandle: text(doc.facebookHandle),
    instagramHandle: text(doc.instagramHandle),
    tiktokHandle: text(doc.tiktokHandle),
    youtubeHandle: text(doc.youtubeHandle),
    otherSocialMediaHandle: text(doc.otherSocialMediaHandle),
    vendorCategory: strings(doc.vendorCategory),
    vendorCategoryOther: text(doc.vendorCategoryOther),
    productDescription: text(doc.productDescription),
    phytosanitaryPermitNumber: text(doc.phytosanitaryPermitNumber),
    citesPermitNumber: text(doc.citesPermitNumber),
    foodHandlingCertificateNumber: text(doc.foodHandlingCertificateNumber),
    foodItemList: text(doc.foodItemList),
    citesListedSpecies: yesNo(doc.citesListedSpecies),
    foodHealthTradingDocumentation: text(doc.foodHealthTradingDocumentation),
    foodVendorCertifications: strings(doc.foodVendorCertifications),
    boothSize: text(doc.boothSize),
    boothType: text(doc.boothType),
    boothPositionRequest: text(doc.boothPositionRequest),
    adjacentBoothRequested: yesNo(doc.adjacentBoothRequested),
    adjacentBoothVendorName: text(doc.adjacentBoothVendorName),
    specialDisplayRequirements: text(doc.specialDisplayRequirements),
    tableCount: numberText(doc.tableCount),
    chairCount: numberText(doc.chairCount),
    powerRequired: yesNo(doc.powerRequired),
    electricalOutletsRequired: numberText(doc.electricalOutletsRequired),
    electricalEquipmentEntries: electricalRows(doc.electricalEquipmentEntries),
    gasEquipmentEntries: gasAnswer === 'true' ? gasRows(doc.gasEquipmentEntries) : [],
    bringsGasEquipment: gasAnswer,
    waterRequired: yesNo(doc.waterRequired),
    waterIntendedUse: text(doc.waterIntendedUse),
    wastewaterDrainageRequired: yesNo(doc.wastewaterDrainageRequired),
    wastewaterDrainageDetails: text(doc.wastewaterDrainageDetails),
    staffCount: numberText(doc.staffCount),
    setupDay: text(doc.setupDay),
    setupSlot: text(doc.setupSlot),
    vehicles: vehicleRows(doc.vehicles),
    loadOutSlot: text(doc.loadOutSlot),
    bio: text(doc.bio),
    marketingPermission: text(doc.marketingPermission),
    marketingAssets: { ...INITIAL_STATE.marketingAssets },
    publicLiabilityInsurancePolicyNumber: text(doc.publicLiabilityInsurancePolicyNumber),
    productLiabilityInsurancePolicyNumber: text(doc.productLiabilityInsurancePolicyNumber),
    paymentMethodsAccepted: strings(doc.paymentMethodsAccepted),
    paymentReference: text(doc.paymentReference),
    termsAccepted: doc.termsAccepted === true,
    signatureFullName: text(doc.signatureFullName),
    wasteTypes: strings(doc.wasteTypes),
    wasteTypesOther: text(doc.wasteTypesOther),
    storageRiskAcknowledged: doc.storageRiskAcknowledged === true,
  };
}

/** Puts the original locked values back over whatever a restored draft or a tampered request holds. */
export function withLockedEditValues(
  state: VendorRegisterFormState,
  original: VendorRegisterFormState,
): VendorRegisterFormState {
  return {
    ...state,
    boothSize: original.boothSize,
    tableCount: original.tableCount,
    chairCount: original.chairCount,
    bringsGasEquipment: original.bringsGasEquipment,
    gasEquipmentEntries: original.gasEquipmentEntries,
  };
}
