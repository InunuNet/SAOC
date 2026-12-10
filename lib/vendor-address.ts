// The vendor registration's two addresses, held as standard parts so a browser can fill them
// (street, complex or unit, suburb, city, province, postal code). Pure and client-safe: the form,
// the draft restore and the server validator all use this one module. The composed single string
// (lines joined) is still what the admin view, CSV, emails and the listing read.

export interface VendorAddressParts {
  street: string;
  line2: string;
  suburb: string;
  city: string;
  province: string;
  postalCode: string;
}

export type VendorAddressPartKey = keyof VendorAddressParts;
export type VendorAddressPrefix = 'physicalAddress' | 'postalAddress';

export const EMPTY_VENDOR_ADDRESS: Readonly<VendorAddressParts> = {
  street: '',
  line2: '',
  suburb: '',
  city: '',
  province: '',
  postalCode: '',
};

export const VENDOR_ADDRESS_PART_KEYS: readonly VendorAddressPartKey[] = [
  'street',
  'line2',
  'suburb',
  'city',
  'province',
  'postalCode',
];

/** Per-part caps; their sum plus five line breaks stays within the 500-character address cap. */
export const VENDOR_ADDRESS_PART_MAX_LENGTHS: Readonly<Record<VendorAddressPartKey, number>> = {
  street: 140,
  line2: 100,
  suburb: 80,
  city: 80,
  province: 80,
  postalCode: 10,
};

/** Exactly this country name means South Africa, as the country question stores it. */
export function isVendorInSouthAfrica(country: unknown): boolean {
  return country === 'South Africa';
}

export const SOUTH_AFRICAN_POSTAL_CODE_PATTERN = /^\d{4}$/;

/** The nine provinces, spelled as Chrome fills them. */
export const SOUTH_AFRICAN_PROVINCES: readonly string[] = [
  'Eastern Cape',
  'Free State',
  'Gauteng',
  'KwaZulu-Natal',
  'Limpopo',
  'Mpumalanga',
  'North West',
  'Northern Cape',
  'Western Cape',
];

const PART_SUFFIX: Readonly<Record<VendorAddressPartKey, string>> = {
  street: 'Street',
  line2: 'Line2',
  suburb: 'Suburb',
  city: 'City',
  province: 'Province',
  postalCode: 'PostalCode',
};

/** The key a part's error or field carries, e.g. physicalAddressStreet. */
export function vendorAddressPartFieldKey(
  prefix: VendorAddressPrefix,
  part: VendorAddressPartKey,
): string {
  return `${prefix}${PART_SUFFIX[part]}`;
}

/** Every part-level key, for the places that must recognise an address error or field. */
export const VENDOR_ADDRESS_ERROR_KEYS: readonly string[] = (
  ['physicalAddress', 'postalAddress'] as const
).flatMap((prefix) =>
  VENDOR_ADDRESS_PART_KEYS.map((part) => vendorAddressPartFieldKey(prefix, part)),
);

export function trimVendorAddressParts(parts: VendorAddressParts): VendorAddressParts {
  return {
    street: parts.street.trim(),
    line2: parts.line2.trim(),
    suburb: parts.suburb.trim(),
    city: parts.city.trim(),
    province: parts.province.trim(),
    postalCode: parts.postalCode.trim(),
  };
}

/** The address as lines (blank parts left out); the string the rest of the system reads. */
export function composeVendorAddress(parts: VendorAddressParts): string {
  const trimmed = trimVendorAddressParts(parts);
  return VENDOR_ADDRESS_PART_KEYS.map((key) => trimmed[key])
    .filter((line) => line !== '')
    .join('\n');
}

/** An old single-string address becomes the street line, on one line. */
export function vendorAddressFromLegacyText(text: string): VendorAddressParts {
  const street = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(', ');
  return { ...EMPTY_VENDOR_ADDRESS, street };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads parts from untrusted JSON (a stored draft, a request body). Returns null when the value
 * is not an object or any present part is not a string; a missing part reads as empty.
 */
export function parseVendorAddressParts(value: unknown): VendorAddressParts | null {
  if (!isRecord(value)) return null;
  const parts: VendorAddressParts = { ...EMPTY_VENDOR_ADDRESS };
  for (const key of VENDOR_ADDRESS_PART_KEYS) {
    const part = value[key];
    if (part === undefined) continue;
    if (typeof part !== 'string') return null;
    parts[key] = part;
  }
  return parts;
}

export interface VendorAddressRules {
  /** True when the business is registered in South Africa. */
  inSouthAfrica: boolean;
  /** True for the physical address: street, suburb or city, and (SA) postal code are required. */
  required: boolean;
}

/**
 * Raw validator messages for one address, in the vocabulary of the rest of the form
 * ("<key> is required and must be a non-empty string"). Shared by the form and the server.
 */
export function validateVendorAddressParts(
  prefix: VendorAddressPrefix,
  parts: VendorAddressParts,
  rules: VendorAddressRules,
): string[] {
  const errors: string[] = [];
  const trimmed = trimVendorAddressParts(parts);
  const key = (part: VendorAddressPartKey) => vendorAddressPartFieldKey(prefix, part);
  for (const part of VENDOR_ADDRESS_PART_KEYS) {
    const max = VENDOR_ADDRESS_PART_MAX_LENGTHS[part];
    if (trimmed[part].length > max) errors.push(`${key(part)} must be at most ${max} characters`);
  }
  if (rules.required) {
    if (trimmed.street === '') {
      errors.push(`${key('street')} is required and must be a non-empty string`);
    }
    if (trimmed.suburb === '' && trimmed.city === '') {
      errors.push(`${key('city')} is required and must be a non-empty string`);
    }
    if (rules.inSouthAfrica && trimmed.postalCode === '') {
      errors.push(`${key('postalCode')} is required and must be a non-empty string`);
    }
  }
  if (
    rules.inSouthAfrica &&
    trimmed.postalCode !== '' &&
    !SOUTH_AFRICAN_POSTAL_CODE_PATTERN.test(trimmed.postalCode)
  ) {
    errors.push(`${key('postalCode')} must be a 4-digit postal code`);
  }
  return errors;
}

/**
 * The field keys of the parts whose text differs between two values of one address, so an edit
 * to a part clears that part's error mark and no other.
 */
export function changedVendorAddressFieldKeys(
  prefix: VendorAddressPrefix,
  before: VendorAddressParts,
  after: VendorAddressParts,
): string[] {
  return VENDOR_ADDRESS_PART_KEYS.filter((part) => before[part] !== after[part]).map((part) =>
    vendorAddressPartFieldKey(prefix, part),
  );
}
