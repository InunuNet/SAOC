// The four steps of the vendor registration form and where every field lives. Pure and
// client-safe: no React, no storage. The step map is checked against INITIAL_STATE in
// lib/vendor-register-steps.test.ts, so a field added to the state without a step fails a test.
import type { VendorRegisterFormState } from './vendor-register-form-payload';
import { rawErrorKey } from './vendor-register-field-errors';
import { validateVendorRegisterFormClientSide } from './vendor-register-form-validation';

export type VendorRegisterStepId = 'business' | 'contacts' | 'stand' | 'terms';

export interface VendorRegisterStepDefinition {
  id: VendorRegisterStepId;
  title: string;
  /** Every INITIAL_STATE key rendered (or, for vendorCategoryOther, kept) on this step. */
  fieldKeys: readonly string[];
}

export const VENDOR_REGISTER_STEPS: readonly VendorRegisterStepDefinition[] = [
  {
    id: 'business',
    title: 'Business details',
    fieldKeys: [
      'businessName',
      'tradingNameSameAsBusiness',
      'tradingName',
      'businessEntityType',
      'businessEntityTypeOther',
      'cipcNumber',
      'vatRegistered',
      'vatNumber',
      'countryOfBusinessRegistration',
      'physicalAddress',
      'postalAddressSameAsPhysical',
      'postalAddress',
      'website',
      'facebookHandle',
      'instagramHandle',
      'tiktokHandle',
      'youtubeHandle',
      'otherSocialMediaHandle',
      'vendorCategory',
      'vendorCategoryOther',
      'productDescription',
      'foodItemList',
      'bio',
      'marketingPermission',
      'paymentMethodsAccepted',
    ],
  },
  {
    id: 'contacts',
    title: 'Contacts',
    fieldKeys: [
      'contactPersonName',
      'contactPosition',
      'contactEmail',
      'contactCellPhone',
      'alternativeContactNumber',
      'accountsContactName',
      'accountsContactEmail',
      'emergencyContactName',
      'emergencyContactRelationship',
      'emergencyContactCellPhone',
    ],
  },
  {
    id: 'stand',
    title: 'Stand & logistics',
    fieldKeys: [
      'boothSize',
      'boothType',
      'boothPositionRequest',
      'adjacentBoothRequested',
      'adjacentBoothVendorName',
      'specialDisplayRequirements',
      'tableCount',
      'chairCount',
      'powerRequired',
      'electricalOutletsRequired',
      'electricalEquipmentEntries',
      'gasEquipmentEntries',
      'waterRequired',
      'waterIntendedUse',
      'wastewaterDrainageRequired',
      'wastewaterDrainageDetails',
      'staffCountSetupDay',
      'staffCountDay1',
      'staffCountDay2',
      'staffCountDay3',
      'staffCountBreakdownDay',
      'carRegistrationNumber',
      'suvBakkieRegistrationNumber',
      'panelVanRegistrationNumber',
      'deliveryVanRegistrationNumber',
      'truckRegistrationNumber',
      'trailerRegistrationNumber',
      'otherVehicleRegistrationNumber',
      'otherVehicleDescription',
      'loadInSlot',
      'loadOutSlot',
      'storageRiskAcknowledged',
      'wasteTypes',
      'wasteTypesOther',
    ],
  },
  {
    id: 'terms',
    title: 'Documents & terms',
    fieldKeys: [
      'citesListedSpecies',
      'citesPermitNumber',
      'phytosanitaryPermitNumber',
      'foodHandlingCertificateNumber',
      'foodHealthTradingDocumentation',
      'foodVendorCertifications',
      'publicLiabilityInsurancePolicyNumber',
      'productLiabilityInsurancePolicyNumber',
      'paymentReference',
      'signatureFullName',
      'termsAccepted',
    ],
  },
];

export const LAST_VENDOR_REGISTER_STEP_INDEX = VENDOR_REGISTER_STEPS.length - 1;

const STAND_STEP_INDEX = 2;

/** Row-cell keys the validators report without a table name; they belong to the stand step. */
const TABLE_CELL_KEYS: readonly string[] = [
  'equipment',
  'quantity',
  'wattage',
  'runningTimePerDay',
  'equipmentType',
  'gasType',
  'cylinderSize',
  'cylinderCount',
];

const STEP_INDEX_BY_KEY: ReadonlyMap<string, number> = new Map(
  VENDOR_REGISTER_STEPS.flatMap((step, index) =>
    step.fieldKeys.map((key): [string, number] => [key, index]),
  ),
);

/** Step an error key belongs to. A key that names no field goes to the last step, where the summary is. */
export function stepIndexOfErrorKey(key: string): number {
  const known = STEP_INDEX_BY_KEY.get(key);
  if (known !== undefined) return known;
  if (TABLE_CELL_KEYS.includes(key)) return STAND_STEP_INDEX;
  return LAST_VENDOR_REGISTER_STEP_INDEX;
}

/** The raw validator messages that belong to one step, in their original order. */
export function errorsForStep(rawErrors: readonly string[], stepIndex: number): string[] {
  return rawErrors.filter((raw) => stepIndexOfErrorKey(rawErrorKey(raw)) === stepIndex);
}

/** Client-side errors for one step only; later steps stay silent until the vendor reaches them. */
export function validateVendorRegisterStep(
  state: VendorRegisterFormState,
  stepIndex: number,
): string[] {
  return errorsForStep(validateVendorRegisterFormClientSide(state), stepIndex);
}

/** Lowest step that has an error in the list, or null when the list is empty. */
export function firstStepWithErrors(rawErrors: readonly string[]): number | null {
  if (rawErrors.length === 0) return null;
  return Math.min(...rawErrors.map((raw) => stepIndexOfErrorKey(rawErrorKey(raw))));
}
