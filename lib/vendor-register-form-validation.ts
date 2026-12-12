import {
  buildVehicleEntries,
  isElectricalEquipmentApplicable,
  isGasEquipmentApplicable,
  isPostalAddressFieldApplicable,
  type VendorRegisterFormState,
} from '@/lib/vendor-register-form-payload';
import {
  GAS_ANSWER_REQUIRED_ERROR,
  GAS_ROWS_REQUIRED_ERROR,
  isGasRowTouched,
} from '@/lib/vendor-gas-answer';
import {
  isStaffCountText,
  STAFF_COUNT_ERROR,
  STAFF_COUNT_REQUIRED_ERROR,
} from '@/lib/vendor-staff-count';
import { capCountError } from '@/lib/vendor-stand-extras-caps';
import { isValidPhone } from '@/lib/phone';
import { phoneProblemMessage } from '@/lib/phone';
import { isVendorInSouthAfrica, validateVendorAddressParts } from '@/lib/vendor-address';
import { setupChoiceErrors } from '@/lib/vendor-setup-slots';
import { validateVehicleEntries } from '@/lib/vendor-vehicles';
import { HOSTNAME_EMAIL_PATTERN } from '@/lib/single-email-address';
import { BIO_WORD_COUNT_ERROR, isBioWordCountInBounds } from '@/lib/vendor-bio';
import { FIELD_MAX_LENGTHS } from '@/lib/vendor-field-limits';

const STRICT_INTEGER_PATTERN = /^\d+$/;

function isPositiveWholeNumber(raw: string): boolean {
  const value = raw.trim();
  return STRICT_INTEGER_PATTERN.test(value) && Number(value) > 0;
}
const EMAIL_PATTERN = HOSTNAME_EMAIL_PATTERN;

/** The server's per-field character caps, applied to the trimmed text the payload sends. */
function maxLengthErrors(state: VendorRegisterFormState): string[] {
  const errors: string[] = [];
  for (const [key, max] of Object.entries(FIELD_MAX_LENGTHS)) {
    // Keys of the cap table that are also form-state keys; others (legacy) are not in state.
    const value: unknown = (state as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim().length > max) {
      errors.push(`${key} must be at most ${max} characters`);
    }
  }
  return errors;
}

/**
 * Pure client-side pre-submit validator. Mirrors validateVendorSubmissionInput()'s error
 * vocabulary (lib/vendor-submissions.ts) byte-for-byte, so the existing humaniseFieldError()
 * mapping (lib/vendor-register-response.ts) keeps working unmodified against these messages
 * too. Returns an empty array when the form is submittable.
 *
 * Never uses Number.parseInt to decide validity -- Number.parseInt('1.5', 10) and
 * Number.parseInt('1e3', 10) both resolve to 1, which is the root cause of Brad's "submit did
 * nothing" live-testing report (2026-08-18): malformed booth counts were silently accepted.
 * A strict whole-number regex against the raw string is used instead.
 */
export function validateVendorRegisterFormClientSide(state: VendorRegisterFormState): string[] {
  const errors: string[] = [];

  if (state.businessName.trim() === '') {
    errors.push('businessName is required and must be a non-empty string');
  }
  if (state.contactPersonName.trim() === '') {
    errors.push('contactPersonName is required and must be a non-empty string');
  }
  const addressRules = {
    inSouthAfrica: isVendorInSouthAfrica(state.countryOfBusinessRegistration),
  };
  errors.push(
    ...validateVendorAddressParts('physicalAddress', state.physicalAddressParts, {
      ...addressRules,
      required: true,
    }),
  );
  if (isPostalAddressFieldApplicable(state)) {
    errors.push(
      ...validateVendorAddressParts('postalAddress', state.postalAddressParts, {
        ...addressRules,
        required: false,
      }),
    );
  }
  const contactCellPhone = state.contactCellPhone.trim();
  if (contactCellPhone === '') {
    errors.push('contactCellPhone is required and must be a non-empty string');
  } else if (!isValidPhone(contactCellPhone)) {
    errors.push(phoneProblemMessage('contactCellPhone', contactCellPhone));
    errors.push('contactCellPhone must be a valid phone number');
  }
  const contactEmail = state.contactEmail.trim();
  if (contactEmail === '') {
    errors.push('contactEmail is required and must be a non-empty string');
  } else if (!EMAIL_PATTERN.test(contactEmail)) {
    errors.push('contactEmail must be a valid email address');
  }
  const alternativeContactNumber = state.alternativeContactNumber.trim();
  if (alternativeContactNumber !== '' && !isValidPhone(alternativeContactNumber)) {
    errors.push(phoneProblemMessage('alternativeContactNumber', alternativeContactNumber));
    errors.push('alternativeContactNumber must be a valid phone number');
  }
  const accountsContactEmail = state.accountsContactEmail.trim();
  if (accountsContactEmail !== '' && !EMAIL_PATTERN.test(accountsContactEmail)) {
    errors.push('accountsContactEmail must be a valid email address');
  }
  const emergencyContactName = state.emergencyContactName.trim();
  if (emergencyContactName === '') {
    errors.push('emergencyContactName is required and must be a non-empty string');
  }
  const emergencyContactCellPhone = state.emergencyContactCellPhone.trim();
  if (emergencyContactCellPhone === '') {
    errors.push('emergencyContactCellPhone is required and must be a non-empty string');
  } else if (!isValidPhone(emergencyContactCellPhone)) {
    errors.push(phoneProblemMessage('emergencyContactCellPhone', emergencyContactCellPhone));
    errors.push('emergencyContactCellPhone must be a valid phone number');
  }
  if (state.productDescription.trim() === '') {
    errors.push('productDescription is required and must be a non-empty string');
  }
  if (state.vendorCategory.length === 0) {
    errors.push('vendorCategory is required and must be a non-empty array');
  }

  // M2 F14/F17 (vendor-gated-registration-flow) -- boothSize replaces the deprecated-in-place
  // free-numeric boothCount above; it is a fixed 3-value radio (single/double/triple), not an
  // integer, so no STRICT_INTEGER_PATTERN check applies here any more.
  if (state.boothSize.trim() === '') {
    errors.push('boothSize is required and must be a non-empty string');
  }

  const tableCount = state.tableCount.trim();
  if (tableCount !== '' && !STRICT_INTEGER_PATTERN.test(tableCount)) {
    errors.push('tableCount must be a non-negative integer');
  } else {
    const problem = capCountError('tableCount', Number(tableCount), state.boothSize);
    if (problem !== null) errors.push(problem);
  }

  const chairCount = state.chairCount.trim();
  if (chairCount !== '' && !STRICT_INTEGER_PATTERN.test(chairCount)) {
    errors.push('chairCount must be a non-negative integer');
  } else {
    const problem = capCountError('chairCount', Number(chairCount), state.boothSize);
    if (problem !== null) errors.push(problem);
  }

  // One staff number, 1 to 10 (lib/vendor-staff-count.ts), required.
  if (state.staffCount.trim() === '') {
    errors.push(STAFF_COUNT_REQUIRED_ERROR);
  } else if (!isStaffCountText(state.staffCount)) {
    errors.push(STAFF_COUNT_ERROR);
  }

  // Round 1 F5 -- the same set-up and vehicle rules the server applies to the payload.
  errors.push(
    ...setupChoiceErrors(
      state.setupDay === '' ? undefined : state.setupDay,
      state.setupSlot === '' ? undefined : state.setupSlot,
    ),
  );
  errors.push(...validateVehicleEntries(buildVehicleEntries(state.vehicles)));

  if (state.powerRequired === '') {
    errors.push('powerRequired is required and must be a boolean');
  }

  // round2 BUG 18 -- the three whole-number fields the payload builder would otherwise truncate
  // with parseInt ("2.5" -> 2, "1e3" -> 1). Same strict pattern, same gates as the payload.
  if (isElectricalEquipmentApplicable(state)) {
    const outlets = state.electricalOutletsRequired.trim();
    if (outlets !== '' && !STRICT_INTEGER_PATTERN.test(outlets)) {
      errors.push('electricalOutletsRequired must be a non-negative integer');
    }
    for (const row of state.electricalEquipmentEntries) {
      const touched = [row.equipment, row.quantity, row.wattage, row.runningTimePerDay].some(
        (value) => value.trim() !== '',
      );
      if (touched && !isPositiveWholeNumber(row.quantity)) {
        errors.push('quantity is required and must be a positive integer');
      }
    }
  }
  if (state.bringsGasEquipment === '') {
    errors.push(GAS_ANSWER_REQUIRED_ERROR);
  } else if (
    state.bringsGasEquipment === 'true' &&
    !state.gasEquipmentEntries.some((row) => isGasRowTouched(row))
  ) {
    errors.push(GAS_ROWS_REQUIRED_ERROR);
  }
  if (isGasEquipmentApplicable() && state.bringsGasEquipment === 'true') {
    for (const row of state.gasEquipmentEntries) {
      const touched = [row.equipmentType, row.gasType, row.cylinderSize, row.cylinderCount].some(
        (value) => value.trim() !== '',
      );
      if (touched && !isPositiveWholeNumber(row.cylinderCount)) {
        errors.push('cylinderCount is required and must be a positive integer');
      }
    }
  }

  // The bio is optional, but a non-empty one must be 20-100 words: the server's exact rule.
  if (state.bio.trim() !== '' && !isBioWordCountInBounds(state.bio)) {
    errors.push(BIO_WORD_COUNT_ERROR);
  }

  errors.push(...maxLengthErrors(state));

  if (state.signatureFullName.trim() === '') {
    errors.push('signatureFullName is required and must be a non-empty string');
  }

  if (state.termsAccepted !== true) {
    errors.push('termsAccepted must be true');
  }

  return errors;
}
