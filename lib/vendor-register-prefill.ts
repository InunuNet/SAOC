// Answers the vendor already gave on the short application, offered as starting values on the
// registration form (10 Dec usability redesign). Pure and client-safe: it only reads a plain
// object (the stored application document) and returns the fields to start with. A vendor's own
// saved draft always wins over these. Categories use the application's list, which is
// byte-identical to the registration list (see lib/vendor-submissions.ts).
import type { VendorRegisterFormState } from './vendor-register-form-payload';
import { VENDOR_APPLICATION_CATEGORIES } from './vendor-applications';
import { normaliseEmailInput } from './single-email-address';

export type VendorRegisterPrefill = Partial<
  Pick<
    VendorRegisterFormState,
    | 'tradingName'
    | 'contactPersonName'
    | 'contactEmail'
    | 'contactCellPhone'
    | 'vendorCategory'
  >
>;

const TEXT_FIELDS = ['tradingName', 'contactPersonName', 'contactEmail', 'contactCellPhone'] as const;

/**
 * The signature's full name starts as the main contact's name. A name already typed (a saved
 * draft) wins; the contact name only fills an empty box.
 */
export function withSignatureDefault(state: VendorRegisterFormState): VendorRegisterFormState {
  if (state.signatureFullName.trim() !== '') return state;
  const contact = state.contactPersonName.trim();
  return contact === '' ? state : { ...state, signatureFullName: contact };
}

export function buildVendorRegisterPrefill(application: Record<string, unknown>): VendorRegisterPrefill {
  const prefill: VendorRegisterPrefill = {};
  for (const field of TEXT_FIELDS) {
    const value = application[field];
    if (typeof value !== 'string') continue;
    const cleaned = field === 'contactEmail' ? normaliseEmailInput(value) : value.trim();
    if (cleaned !== '') prefill[field] = cleaned;
  }
  const categories = application.vendorCategory;
  if (Array.isArray(categories)) {
    const known = categories.filter(
      (entry): entry is (typeof VENDOR_APPLICATION_CATEGORIES)[number] =>
        typeof entry === 'string' &&
        (VENDOR_APPLICATION_CATEGORIES as readonly string[]).includes(entry),
    );
    if (known.length > 0) prefill.vendorCategory = known;
  }
  return prefill;
}
