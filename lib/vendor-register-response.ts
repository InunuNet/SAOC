import { foldPhoneErrors, phoneProblemSentence } from './phone';
import { vendorExtraOverCapSentenceFor } from './vendor-stand-extras-caps';
import { nosOrigin } from './site-hosts';
import { gasAnswerSentenceFor } from './vendor-gas-answer';
import { STAFF_COUNT_SENTENCE } from './vendor-staff-count';

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;

/**
 * UI-legible discriminated union describing every real shape
 * VendorRegistrationHandlerResult (lib/vendor-registration-handler.ts, F5) can return, plus a
 * network-failure case for a thrown fetch. The only place API response bodies are turned into
 * copy the submitter reads -- see contracts/golden/vendor-form-ui/README.md.
 */
export type VendorRegisterResponseDescription =
  | {
      kind: 'success';
      id: string;
      message: string;
      paymentUrl?: string;
      /** True only when the server confirmed the pay-link email went out. */
      paymentLinkEmailed?: boolean;
    }
  | { kind: 'validation-error'; message: string; fieldErrors: string[] }
  | { kind: 'rate-limited'; message: string; retryAfterMs: number; retryAfterLabel: string }
  | { kind: 'session-expired'; message: string }
  | { kind: 'form-session-mismatch'; message: string }
  | { kind: 'error'; message: string };

interface SuccessBody {
  success: true;
  id: string;
  paymentUrl?: unknown;
  paymentLinkEmailed?: unknown;
}

interface ValidationErrorBody {
  error: string;
  fieldErrors: string[];
}

interface RateLimitedBody {
  error: string;
  retryAfterMs: number;
}

interface GenericErrorBody {
  error: string;
}

function isSuccessBody(body: unknown): body is SuccessBody {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { success?: unknown }).success === true &&
    typeof (body as { id?: unknown }).id === 'string'
  );
}

function isValidationErrorBody(body: unknown): body is ValidationErrorBody {
  return (
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as { fieldErrors?: unknown }).fieldErrors)
  );
}

function isRateLimitedBody(body: unknown): body is RateLimitedBody {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { retryAfterMs?: unknown }).retryAfterMs === 'number'
  );
}

function isGenericErrorBody(body: unknown): body is GenericErrorBody {
  return typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string';
}

/**
 * Formats a retry-after duration as legible copy (minutes below an hour, hours and remaining
 * minutes at or above an hour) -- never a raw millisecond count, which is not something a
 * submitter can act on.
 */
export function formatRetryAfter(ms: number): string {
  if (ms < MS_PER_HOUR) {
    const minutes = Math.max(1, Math.round(ms / MS_PER_MINUTE));
    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  }
  const hours = Math.floor(ms / MS_PER_HOUR);
  const remainingMinutes = Math.round((ms % MS_PER_HOUR) / MS_PER_MINUTE);
  const hourLabel = hours === 1 ? '1 hour' : `${hours} hours`;
  if (remainingMinutes === 0) {
    return hourLabel;
  }
  const minuteLabel = remainingMinutes === 1 ? '1 minute' : `${remainingMinutes} minutes`;
  return `${hourLabel} ${minuteLabel}`;
}

/**
 * Human-facing field labels for every key validateVendorSubmissionInput() (lib/vendor-
 * submissions.ts, F4) can name in a fieldErrors string -- short British-English phrases, not
 * the full form-copy label from field-spec.golden.json (e.g. "Business name", not "Vendor /
 * business name"), since these are read inline in a sentence like "Business name is required."
 * Keys are checked longest-first so no field key can be shadowed by a shorter one that happens
 * to be a prefix of it.
 */
const VENDOR_FIELD_LABELS: Record<string, string> = {
  businessName: 'Business name',
  tradingName: 'Trading name',
  indicativeBoothCount: 'Stand size',
  businessEntityType: 'Business entity type',
  businessEntityTypeOther: 'Business entity type (other)',
  countryOfBusinessRegistration: 'Country of business registration',
  contactPersonName: 'Contact person name',
  contactPosition: 'Contact person position',
  contactCellPhone: 'Cell phone number',
  contactEmail: 'Email address',
  physicalAddress: 'Physical address',
  postalAddress: 'Postal address',
  physicalAddressStreet: 'Street address',
  physicalAddressLine2: 'Complex, building or unit',
  physicalAddressSuburb: 'Suburb',
  physicalAddressCity: 'City or town',
  physicalAddressProvince: 'Province',
  physicalAddressPostalCode: 'Postal code',
  postalAddressStreet: 'Postal address: street address',
  postalAddressLine2: 'Postal address: complex, building or unit',
  postalAddressSuburb: 'Postal address: suburb',
  postalAddressCity: 'Postal address: city or town',
  postalAddressProvince: 'Postal address: province',
  postalAddressPostalCode: 'Postal address: postal code',
  alternativeContactNumber: 'Alternative contact number',
  accountsContactName: 'Accounts contact name',
  accountsContactEmail: 'Accounts contact email address',
  emergencyContactName: 'Emergency contact full name',
  emergencyContactRelationship: 'Emergency contact relationship',
  emergencyContactCellPhone: 'Emergency contact cell phone number',
  cipcNumber: 'CIPC number',
  vatNumber: 'VAT number',
  website: 'Website',
  socialMediaHandle: 'Social media handle',
  vendorCategory: 'Vendor category',
  productDescription: 'Product description',
  phytosanitaryPermitNumber: 'Phytosanitary permit number',
  citesPermitNumber: 'CITES permit number',
  foodHandlingCertificateNumber: 'Food handling certificate number',
  foodItemList: 'Food item list',
  boothCount: 'Number of stands',
  boothType: 'Stand type',
  tableCount: 'Number of tables',
  chairCount: 'Number of chairs',
  powerRequired: 'Power required',
  electricalLoad: 'Electrical load',
  waterRequired: 'Water access required',
  staffPerDay: 'Staff per day',
  vehicleRegistrations: 'Vehicle registration number(s)',
  loadInSlot: 'Load-in time slot',
  loadOutSlot: 'Load-out time slot',
  bio: 'Vendor bio',
  paymentMethodsAccepted: 'Payment methods offered at stand',
  paymentReference: 'Payment reference',
  // "and", not "&" -- renderToStaticMarkup HTML-escapes a literal "&" to "&amp;" in serialized
  // text output, which would break a literal substring match against this label elsewhere.
  termsAccepted: 'Terms and Conditions',
  // round2 BUG 4: labels below are the exact visible form labels. Source per key:
  // boothSize is the legend at VendorBoothFieldset.tsx:57 minus "required" (the sentence adds it); staffCount* VendorStaffPassesFieldset.tsx:29-33;
  // electricalOutletsRequired VendorBoothUtilitiesFieldset.tsx:50;
  // equipment/quantity/wattage/runningTimePerDay VendorElectricalEquipmentTable.tsx:48,62,77,95;
  // equipmentType/gasType/cylinderSize/cylinderCount VendorGasEquipmentTable.tsx:42,56,71,86;
  // otherVehicleDescription VendorBoothFieldset.tsx:88; signatureFullName
  // VendorDeclarationFieldset.tsx:66; *Handle VendorContactFieldset.tsx:48,58,68,78,88;
  // wasteTypes VendorWasteFieldset.tsx:41; marketingPermission VendorMarketingFieldset.tsx:66.
  boothSize: 'Stand size',
  staffCount: 'Number of staff',
  bringsGasEquipment: 'Gas, open-flame or heat-producing equipment',
  gasEquipmentEntries: 'Gas equipment you will bring',
  staffCountSetupDay: 'Setup Day',
  staffCountDay1: 'Day 1',
  staffCountDay2: 'Day 2',
  staffCountDay3: 'Day 3',
  staffCountBreakdownDay: 'Breakdown Day',
  electricalOutletsRequired: 'Number of electrical outlets required',
  equipment: 'Equipment',
  quantity: 'Quantity',
  wattage: 'Wattage',
  runningTimePerDay: 'Running time per day',
  equipmentType: 'Equipment type',
  gasType: 'Gas type',
  cylinderSize: 'Cylinder size',
  cylinderCount: 'Cylinder count',
  otherVehicleDescription: 'Other vehicle description',
  setupDay: 'Preferred set-up day',
  setupSlot: 'Preferred set-up time slot',
  vehicles: 'Vehicles',
  registrationNumber: 'Registration number',
  vehicleType: 'Vehicle type',
  vehicleTypeOther: 'Other vehicle description',
  signatureFullName: 'Full name (signature)',
  facebookHandle: 'Facebook',
  instagramHandle: 'Instagram',
  tiktokHandle: 'TikTok',
  youtubeHandle: 'YouTube',
  otherSocialMediaHandle: 'Other social media handle/link',
  wasteTypes: 'Waste generated by your operation',
  marketingPermission: 'Marketing permission',
  marketingAssets: 'Logo and photos',
};

const VENDOR_FIELD_KEYS_LONGEST_FIRST = Object.keys(VENDOR_FIELD_LABELS).sort(
  (a, b) => b.length - a.length,
);

/**
 * The error summary's lines: each bad phone number once, led by its field label so the line says
 * which number it is about ("Cell phone number: enter a 10-digit number, ..."); every other
 * message as humaniseFieldError words it.
 */
export function summaryErrorLines(
  rawErrors: readonly string[],
): { raw: string; text: string }[] {
  return foldPhoneErrors(rawErrors).map((raw) => {
    const sentence = humaniseFieldError(raw);
    if (phoneProblemSentence(raw) === null) return { raw, text: sentence };
    const key = VENDOR_FIELD_KEYS_LONGEST_FIRST.find((candidate) => raw.startsWith(`${candidate} `));
    if (!key) return { raw, text: sentence };
    const lowered = `${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`;
    return { raw, text: `${VENDOR_FIELD_LABELS[key]}: ${lowered}` };
  });
}

/**
 * Turns one raw validateVendorSubmissionInput() error string (schema-flavoured, camelCase --
 * e.g. "businessName is required and must be a non-empty string") into a short, legible
 * British-English sentence keyed on the field name prefix of the message -- e.g. "Business name
 * is required." An error whose field prefix is not one of the 35 known keys (or whose wording
 * this function does not recognise) falls through to a generic instruction rather than
 * fabricating a guess.
 */
export function humaniseFieldError(rawMessage: string): string {
  const key = VENDOR_FIELD_KEYS_LONGEST_FIRST.find((candidate) =>
    rawMessage.startsWith(`${candidate} `),
  );
  if (!key) {
    return 'Please check the highlighted fields.';
  }
  const label = VENDOR_FIELD_LABELS[key];

  const overCapSentence = vendorExtraOverCapSentenceFor(rawMessage);
  if (overCapSentence !== null) {
    return overCapSentence;
  }
  const phoneSentence = phoneProblemSentence(rawMessage);
  if (phoneSentence !== null) {
    return phoneSentence;
  }
  const gasSentence = gasAnswerSentenceFor(rawMessage);
  if (gasSentence !== null) {
    return gasSentence;
  }
  if (key === 'staffCount') {
    return STAFF_COUNT_SENTENCE;
  }
  if (key === 'indicativeBoothCount') {
    return 'Choose a stand size.';
  }
  if (rawMessage.includes('must be true')) {
    return `${label} must be accepted.`;
  }
  if (rawMessage.includes('is required')) {
    return `${label} is required.`;
  }
  if (rawMessage.includes('invalid value')) {
    return `${label} contains an invalid value.`;
  }
  return `${label} is invalid.`;
}

/**
 * The pay link is only offered when it is https (live and beta) or sits on the configured NOS
 * site origin, which is plain http on a local machine.
 */
export function isTrustedPaymentUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  try {
    return url.origin === new URL(nosOrigin()).origin;
  } catch {
    return false;
  }
}

/**
 * Maps an HTTP status + response body from POST /api/vendors/register into UI-legible copy.
 * `status` 0 with `body` undefined is this module's convention for a thrown fetch (no response
 * reached at all), mirroring TicketPurchaseForm's own catch-block treatment of a network
 * failure.
 */
export const SESSION_EXPIRED_MESSAGE =
  'For your security, please enter your code again. Your answers are kept.';

/** Shown when the open form belongs to a different business than the signed-in session. */
export const FORM_SESSION_MISMATCH_MESSAGE =
  'This form belongs to a different business. Reload the page to carry on.';

/** Shown when a registered vendor's corrections were saved (POST /api/vendors/register/edit). */
export const VENDOR_EDIT_SUCCESS_MESSAGE = 'Thank you. Your corrections have been saved.';

/** Shown when the vendor pressed send without changing anything; their one correction is kept. */
export const VENDOR_EDIT_NO_CHANGES_MESSAGE =
  'You have not changed anything yet. Make your corrections, then press Send my corrections.';

/** The edit route's code for that answer (lib/vendor-registration-edit-handler.ts). */
const VENDOR_EDIT_NO_CHANGES_STATUS = 422;
const VENDOR_EDIT_NO_CHANGES_CODE = 'no-changes';

/**
 * The correction route's answer as UI copy. Its success is a 200 with its own message (never the
 * create route's "received", and never a payment link), and a submit that changed nothing gets
 * its own plain answer; every other answer reads the same as a registration's.
 */
export function describeVendorEditResponse(
  status: number,
  body: unknown,
): VendorRegisterResponseDescription {
  if (status === 200 && isSuccessBody(body)) {
    return { kind: 'success', id: body.id, message: VENDOR_EDIT_SUCCESS_MESSAGE };
  }
  if (
    status === VENDOR_EDIT_NO_CHANGES_STATUS &&
    isGenericErrorBody(body) &&
    body.error === VENDOR_EDIT_NO_CHANGES_CODE
  ) {
    return { kind: 'error', message: VENDOR_EDIT_NO_CHANGES_MESSAGE };
  }
  return describeVendorRegistrationResponse(status, body);
}

export function describeVendorRegistrationResponse(
  status: number,
  body: unknown,
): VendorRegisterResponseDescription {
  if (status === 201 && isSuccessBody(body)) {
    return {
      kind: 'success',
      id: body.id,
      message: 'Your vendor registration has been received.',
      ...(typeof body.paymentUrl === 'string' && isTrustedPaymentUrl(body.paymentUrl)
        ? { paymentUrl: body.paymentUrl, paymentLinkEmailed: body.paymentLinkEmailed === true }
        : {}),
    };
  }

  if (status === 400 && isValidationErrorBody(body)) {
    return {
      kind: 'validation-error',
      message: body.error,
      fieldErrors: body.fieldErrors,
    };
  }

  if (status === 429 && isRateLimitedBody(body)) {
    return {
      kind: 'rate-limited',
      message: body.error,
      retryAfterMs: body.retryAfterMs,
      retryAfterLabel: formatRetryAfter(body.retryAfterMs),
    };
  }

  if (status === 409 && isGenericErrorBody(body) && body.error === 'form-session-mismatch') {
    return { kind: 'form-session-mismatch', message: FORM_SESSION_MISMATCH_MESSAGE };
  }

  // The registration session lasts four hours; past that the server answers 403. The form keeps
  // every answer and asks for the code again in place.
  if (status === 403) {
    return { kind: 'session-expired', message: SESSION_EXPIRED_MESSAGE };
  }

  if (isGenericErrorBody(body)) {
    return { kind: 'error', message: body.error };
  }

  return { kind: 'error', message: 'Something went wrong. Please try again.' };
}
