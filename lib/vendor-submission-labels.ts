// Display labels for the stored slugs of a vendor registration, as the registration form shows
// them (components/vendors/*Fieldset.tsx). Shared by the admin detail view and the CSV export so
// the two never disagree. Pure, no imports.

export const ENTITY_TYPE_LABELS: Readonly<Record<string, string>> = {
  company: 'Company',
  'close-corporation': 'Close Corporation',
  'sole-proprietor': 'Sole Proprietor',
  partnership: 'Partnership',
  individual: 'Individual',
  other: 'Other',
};

export const WASTE_TYPE_LABELS: Readonly<Record<string, string>> = {
  general: 'General waste',
  'cardboard-packaging': 'Cardboard / packaging',
  'plant-material': 'Plant material',
  'food-waste': 'Food Waste',
  wastewater: 'Wastewater',
  other: 'Other',
};

export const FOOD_CERTIFICATION_LABELS: Readonly<Record<string, string>> = {
  'mobile-coa': 'Mobile certificate of acceptability',
  'perishable-foodstuff-licence': 'Perishable Foodstuff Licence',
  'hawker-informal-trading-permit': 'Hawker/Informal Trading Permit',
  'mobile-gas-compliance-certificate': 'Mobile gas certificate of compliance',
  'fire-safety-compliance': 'Fire safety compliance',
  'vehicle-fitness-certificate': 'Certificate of fitness for vehicles',
};

export const PAYMENT_METHOD_LABELS: Readonly<Record<string, string>> = {
  cash: 'Cash',
  card: 'Card',
  eft: 'EFT',
  'not-applicable': 'Not applicable',
};

/** "plant-material" becomes "Plant material": the fallback for a slug with no label. */
export function humanise(slug: string): string {
  const spaced = slug.replace(/-/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
