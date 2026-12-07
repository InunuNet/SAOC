#!/usr/bin/env node
// F15 (vendor-gated-registration-flow, M2) -- A29: the bio word-count validator rejects a
// 19-word and a 101-word input and accepts a 60-word input -- a real boundary proof, driving
// the real, exported validateVendorSubmissionInput() (lib/vendor-submissions.ts) end to end,
// not a grep for the numbers 20/100 appearing anywhere in the file (which would pass even if
// the check compared the wrong variable, or compared nothing at all). Mirrors
// check-water-required-validated.mjs's baseInput() pattern.
//
// FIELD/INTERFACE DECISION (flagged, not guessed silently): `bio` is the pre-existing field
// name (types/index.ts, already rendered by VendorMarketingFieldset.tsx with the STALE
// 50-100 word range in its label -- F15 corrects the range to 20-100, per the 26 Aug source
// doc's "Please write a short Vendor Description -- 150 to 200 words"). This check assumes
// `bio` stays OPTIONAL (its current `bio?: string` shape is unchanged by F15 -- only the
// boundary-validation behaviour changes) and that the 20/100-word bound applies only when a
// non-empty bio is actually supplied -- an omitted bio must still be accepted, since the
// source document does not asterisk this field as required and F15's own scope is "correct the
// bio word-count validator", not "make bio required". If that reading is wrong, this check's
// case (4) below will fail loudly (an omitted bio wrongly rejected) rather than silently
// passing on the wrong assumption.
//
// FAILS ON: either boundary case (19, 101 words) passing when it should fail, the valid case
// (60 words) failing, or an omitted bio being wrongly rejected once the new bound is added.
//
// Run as: npx tsx contracts/checks/vendor-gated-registration-flow-m2/check-bio-word-count-boundaries.mjs

import { validateVendorSubmissionInput } from '../../../lib/vendor-submissions.ts';

const failures = [];

// A minimal, otherwise-fully-valid raw input -- every field validateVendorSubmissionInput
// actually requires today, per lib/vendor-submissions.ts. Mirrors check-water-required-
// validated.mjs's baseInput() pattern exactly.
function baseInput(bioOverride) {
  const input = {
    businessName: 'Test Orchid Traders',
    contactPersonName: 'Jane Test',
    contactCellPhone: '+27821234567',
    contactEmail: 'jane.test@example.com',
    productDescription: 'Assorted cymbidium and cattleya orchids.',
    physicalAddress: '123 Orchid Lane, Cape Town',
    emergencyContactName: 'John Test',
    emergencyContactCellPhone: '+27837654321',
    vendorCategory: ['orchids'],
    boothCount: 1,
    boothSize: 'single', // M2 fix pass, 2026-09-01: boothSize is now required (lib/vendor-submissions.ts)
    powerRequired: false,
    termsAccepted: true,
  };
  if (bioOverride !== undefined) {
    input.bio = bioOverride;
  }
  return input;
}

// A word is a single whitespace-delimited token -- deliberately single-character ('w'), so the
// exact word count of each generated string is unambiguous AND the total character length
// (at most 101 * 2 - 1 = 201 chars) stays well under FIELD_MAX_LENGTHS.bio's separate
// character cap, which this check is not exercising and must not accidentally trip.
function wordsOf(count) {
  return Array.from({ length: count }, () => 'w').join(' ');
}

// (1) 19 words -- one word under the 20-word floor -- must be rejected, and the rejection
// must name 'bio' (proves the error is actually about bio, not an unrelated field).
{
  const result = validateVendorSubmissionInput(baseInput(wordsOf(19)));
  if (result.valid !== false) {
    failures.push('(1) a 19-word bio (one word under the 20-word floor) was accepted -- expected rejection.');
  } else if (!result.errors.some((e) => e.includes('bio'))) {
    failures.push(`(1) a 19-word bio was correctly rejected, but no reported error names 'bio' -- errors: ${JSON.stringify(result.errors)}.`);
  }
}

// (2) 101 words -- one word over the 100-word ceiling -- must be rejected, and the rejection
// must name 'bio'.
{
  const result = validateVendorSubmissionInput(baseInput(wordsOf(101)));
  if (result.valid !== false) {
    failures.push('(2) a 101-word bio (one word over the 100-word ceiling) was accepted -- expected rejection.');
  } else if (!result.errors.some((e) => e.includes('bio'))) {
    failures.push(`(2) a 101-word bio was correctly rejected, but no reported error names 'bio' -- errors: ${JSON.stringify(result.errors)}.`);
  }
}

// (3) 60 words -- comfortably inside [20, 100] -- must be accepted.
{
  const result = validateVendorSubmissionInput(baseInput(wordsOf(60)));
  if (result.valid !== true) {
    failures.push(`(3) a 60-word bio (inside the 20-100 word range) was wrongly rejected -- errors: ${JSON.stringify(result.errors)}.`);
  }
}

// (4) An omitted bio must still be accepted -- the word-count bound only applies once a bio is
// actually supplied; this must be additive tightening, not a regression forcing the field.
{
  const result = validateVendorSubmissionInput(baseInput(undefined));
  if (result.valid !== true) {
    failures.push(`(4) an omitted bio was wrongly rejected -- errors: ${JSON.stringify(result.errors)}. bio must stay optional.`);
  }
}

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.error(`\n${failures.length} assertion(s) failed.`);
  process.exit(1);
}

console.log(
  'PASS: validateVendorSubmissionInput() rejects a 19-word and a 101-word bio (both naming ' +
    "'bio' in the error), accepts a 60-word bio, and still accepts an omitted bio.",
);
process.exit(0);
