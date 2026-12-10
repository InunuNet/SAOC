// The steps of the vendor registration form and where every field lives. Pure and
// client-safe: no React, no storage. The step map is checked against INITIAL_STATE in
// lib/vendor-register-steps.test.ts, so a field added to the state without a step fails a test.
import { isFoodRetailer, type VendorRegisterFormState } from './vendor-register-form-payload';
import { VENDOR_ADDRESS_ERROR_KEYS } from './vendor-address';
import { rawErrorKey } from './vendor-register-field-errors';
import { validateVendorRegisterFormClientSide } from './vendor-register-form-validation';

export type VendorRegisterStepId =
  | 'start'
  | 'business'
  | 'address'
  | 'sell'
  | 'contacts'
  | 'stand'
  | 'power'
  | 'logistics'
  | 'listing'
  | 'onday'
  | 'food'
  | 'check'
  | 'agree';

export interface VendorRegisterStepDefinition {
  id: VendorRegisterStepId;
  title: string;
  /** Every INITIAL_STATE key rendered (or, for vendorCategoryOther, kept) on this step. */
  fieldKeys: readonly string[];
}

// Thirteen entries: "Before you start" (no fields, not numbered), eleven numbered steps, and
// Food, which is skipped unless the vendor ticked a food category. Steps are numbered 1 to 11,
// or 1 to 12 with Food.
export const VENDOR_REGISTER_STEPS: readonly VendorRegisterStepDefinition[] = [
  { id: 'start', title: 'Before you start', fieldKeys: [] },
  {
    id: 'business',
    title: 'Your business',
    fieldKeys: [
      'businessName',
      'tradingNameSameAsBusiness',
      'tradingName',
      'businessEntityType',
      'businessEntityTypeOther',
      'cipcNumber',
      'vatRegistered',
      'vatNumber',
    ],
  },
  {
    id: 'address',
    title: 'Address',
    fieldKeys: [
      'countryOfBusinessRegistration',
      'physicalAddressParts',
      'postalAddressSameAsPhysical',
      'postalAddressParts',
    ],
  },
  {
    id: 'sell',
    title: 'What you will sell',
    fieldKeys: [
      'vendorCategory',
      'vendorCategoryOther',
      'productDescription',
      'foodItemList',
      'citesListedSpecies',
      'citesPermitNumber',
      'phytosanitaryPermitNumber',
    ],
  },
  {
    id: 'contacts',
    title: 'Contact people',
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
    title: 'Your stand',
    fieldKeys: [
      'boothSize',
      'boothType',
      'boothPositionRequest',
      'adjacentBoothRequested',
      'adjacentBoothVendorName',
      'specialDisplayRequirements',
      'tableCount',
      'chairCount',
    ],
  },
  {
    id: 'power',
    title: 'Power, water and gas',
    fieldKeys: [
      'powerRequired',
      'electricalOutletsRequired',
      'electricalEquipmentEntries',
      'waterRequired',
      'waterIntendedUse',
      'wastewaterDrainageRequired',
      'wastewaterDrainageDetails',
      'gasEquipmentEntries',
    ],
  },
  {
    id: 'logistics',
    title: 'Staff, set-up and pack-up',
    fieldKeys: [
      'staffCountSetupDay',
      'staffCountDay1',
      'staffCountDay2',
      'staffCountDay3',
      'staffCountBreakdownDay',
      'setupDay',
      'setupSlot',
      'vehicles',
      'loadOutSlot',
      'storageRiskAcknowledged',
    ],
  },
  {
    id: 'listing',
    title: 'Your show listing',
    fieldKeys: [
      'marketingPermission',
      'bio',
      'website',
      'facebookHandle',
      'instagramHandle',
      'tiktokHandle',
      'youtubeHandle',
      'otherSocialMediaHandle',
      'marketingAssets',
    ],
  },
  {
    id: 'onday',
    title: 'On the day',
    fieldKeys: [
      'wasteTypes',
      'wasteTypesOther',
      'paymentMethodsAccepted',
      'publicLiabilityInsurancePolicyNumber',
      'productLiabilityInsurancePolicyNumber',
    ],
  },
  {
    id: 'food',
    title: 'Food',
    fieldKeys: [
      'foodVendorCertifications',
      'foodHandlingCertificateNumber',
      'foodHealthTradingDocumentation',
    ],
  },
  { id: 'check', title: 'Check your answers', fieldKeys: [] },
  {
    id: 'agree',
    title: 'Agree and send',
    fieldKeys: ['termsAccepted', 'signatureFullName', 'paymentReference'],
  },
];

export const LAST_VENDOR_REGISTER_STEP_INDEX = VENDOR_REGISTER_STEPS.length - 1;

function indexOfStep(id: VendorRegisterStepId): number {
  return VENDOR_REGISTER_STEPS.findIndex((step) => step.id === id);
}

/** The "Check your answers" page: a page opened from its Change button returns here. */
export const CHECK_VENDOR_REGISTER_STEP_INDEX = indexOfStep('check');
export const ADDRESS_VENDOR_REGISTER_STEP_INDEX = indexOfStep('address');
const FOOD_STEP_INDEX = indexOfStep('food');
const POWER_STEP_INDEX = indexOfStep('power');
const LOGISTICS_STEP_INDEX = indexOfStep('logistics');

/** Row-cell keys the validators report without a table name: the electrical table is on Power. */
const ELECTRICAL_CELL_KEYS: readonly string[] = ['equipment', 'quantity', 'wattage', 'runningTimePerDay'];

/** Row-cell keys of the gas table, which sits on the Power, water and gas page. */
const GAS_CELL_KEYS: readonly string[] = ['equipmentType', 'gasType', 'cylinderSize', 'cylinderCount'];

/** Row-cell keys of the vehicles table, which sits on the staff, set-up and pack-up page. */
const VEHICLE_CELL_KEYS: readonly string[] = ['registrationNumber', 'vehicleType', 'vehicleTypeOther'];

const STEP_INDEX_BY_KEY: ReadonlyMap<string, number> = new Map(
  VENDOR_REGISTER_STEPS.flatMap((step, index) =>
    step.fieldKeys.map((key): [string, number] => [key, index]),
  ),
);

/** False only for the Food step when the vendor has not ticked a food category. */
export function isVendorRegisterStepShown(
  stepIndex: number,
  state: VendorRegisterFormState,
): boolean {
  return stepIndex !== FOOD_STEP_INDEX || isFoodRetailer(state);
}

/** Step indexes the vendor walks through, in order, with Food left out when it does not apply. */
export function shownVendorRegisterStepIndexes(state: VendorRegisterFormState): number[] {
  return VENDOR_REGISTER_STEPS.map((_, index) => index).filter((index) =>
    isVendorRegisterStepShown(index, state),
  );
}

/** The next shown step after this one, or null at the end. */
export function nextShownStepIndex(stepIndex: number, state: VendorRegisterFormState): number | null {
  return shownVendorRegisterStepIndexes(state).find((index) => index > stepIndex) ?? null;
}

/** True when the vendor has put something in any field of this page. */
function stepHasAnswer(state: VendorRegisterFormState, stepIndex: number): boolean {
  return VENDOR_REGISTER_STEPS[stepIndex].fieldKeys.some((key) => {
    // Step field keys are form-state keys by contract, so the lookup is safe.
    const value: unknown = state[key as keyof VendorRegisterFormState];
    if (typeof value === 'string') return value.trim() !== '';
    if (typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.length > 0;
    return value !== null && value !== undefined && typeof value === 'object';
  });
}

/**
 * Where "Save and continue" goes. A page opened from Check your answers (Change) goes straight
 * back to Check, so fixing one answer never means walking the pages in between again. The one
 * detour: ticking Food and beverage retailer opens the Food page, which has nothing in it yet,
 * so that page comes first and then Check.
 */
export function stepAfterSave(
  stepIndex: number,
  state: VendorRegisterFormState,
  returnToCheck: boolean,
): number {
  if (!returnToCheck || stepIndex === CHECK_VENDOR_REGISTER_STEP_INDEX) {
    return nextShownStepIndex(stepIndex, state) ?? stepIndex;
  }
  const foodIsNew =
    stepIndex < FOOD_STEP_INDEX &&
    shownVendorRegisterStepIndexes(state).includes(FOOD_STEP_INDEX) &&
    !stepHasAnswer(state, FOOD_STEP_INDEX);
  return foodIsNew ? FOOD_STEP_INDEX : CHECK_VENDOR_REGISTER_STEP_INDEX;
}

/** The previous shown step before this one, or null at the start. */
export function previousShownStepIndex(
  stepIndex: number,
  state: VendorRegisterFormState,
): number | null {
  const before = shownVendorRegisterStepIndexes(state).filter((index) => index < stepIndex);
  return before.length > 0 ? before[before.length - 1] : null;
}

/** Step an error key belongs to. A key that names no field goes to the last step, where the summary is. */
export function stepIndexOfErrorKey(key: string): number {
  const known = STEP_INDEX_BY_KEY.get(key);
  if (known !== undefined) return known;
  if (VENDOR_ADDRESS_ERROR_KEYS.includes(key)) return ADDRESS_VENDOR_REGISTER_STEP_INDEX;
  if (ELECTRICAL_CELL_KEYS.includes(key)) return POWER_STEP_INDEX;
  if (GAS_CELL_KEYS.includes(key)) return POWER_STEP_INDEX;
  if (VEHICLE_CELL_KEYS.includes(key)) return LOGISTICS_STEP_INDEX;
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
