// Plain-language names for the fields an edit can change, for the admin page and the admin
// email. Names only: values never leave the stored document.

const LABEL_OVERRIDES: Readonly<Record<string, string>> = {
  physicalAddress: 'Physical address',
  physicalAddressParts: 'Physical address',
  postalAddress: 'Postal address',
  postalAddressParts: 'Postal address',
  postalAddressSameAsPhysical: 'Postal address same as physical',
  cipcNumber: 'CIPC number',
  vatNumber: 'VAT number',
  vatRegistered: 'VAT registered',
  logoPath: 'Logo',
  productPhoto1Path: 'Product photo 1',
  productPhoto2Path: 'Product photo 2',
  productPhoto3Path: 'Product photo 3',
  contactCellPhone: 'Contact cell phone',
  emergencyContactCellPhone: 'Emergency contact cell phone',
  setupDay: 'Set-up day',
  setupSlot: 'Set-up time',
  loadOutSlot: 'Pack-up time',
  staffCount: 'Number of staff',
  bio: 'Bio',
};

/** "contactPersonName" -> "Contact person name". */
function humanise(key: string): string {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function vendorEditFieldLabel(key: string): string {
  return LABEL_OVERRIDES[key] ?? humanise(key);
}

/** Labels for a list of changed keys, with duplicates (address and its parts) removed. */
export function vendorEditFieldLabels(keys: readonly string[]): string[] {
  return [...new Set(keys.map(vendorEditFieldLabel))];
}
