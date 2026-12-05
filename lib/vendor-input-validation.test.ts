import assert from 'node:assert/strict';
import test from 'node:test';

import { validateVendorApplicationInput } from './vendor-applications.ts';
import {
  buildVendorSubmission,
  validateVendorSubmissionInput,
  type VendorSubmissionDraft,
} from './vendor-submissions.ts';

const REQUIRED_APPLICATION = 'businessName is required and must be a non-empty string';
const REQUIRED_SUBMISSION_FIELDS = [
  'businessName',
  'contactPersonName',
  'contactCellPhone',
  'contactEmail',
  'productDescription',
  'physicalAddress',
  'emergencyContactName',
  'emergencyContactCellPhone',
];
const UNSAFE_INTEGER = 1e15 * 100; // above Number.MAX_SAFE_INTEGER
const APPLICATION_BASE = {
  businessName: 'Orchid Co',
  contactPersonName: 'A Person',
  contactEmail: 'a@example.test',
  contactCellPhone: '+27821234567',
  vendorCategory: ['orchids'],
  indicativeBoothCount: 1,
};

// round2 BUG 19: whitespace-only required strings must be refused on the server.
test('application: whitespace-only business name is refused', () => {
  const result = validateVendorApplicationInput({ ...APPLICATION_BASE, businessName: '   ' });
  assert.ok(result.errors.includes(REQUIRED_APPLICATION), result.errors.join('|'));
});

test('application: whitespace-only contact name is refused', () => {
  const result = validateVendorApplicationInput({ ...APPLICATION_BASE, contactPersonName: ' \t ' });
  assert.ok(
    result.errors.includes('contactPersonName is required and must be a non-empty string'),
  );
});

test('application: padded real values are still accepted', () => {
  const result = validateVendorApplicationInput({ ...APPLICATION_BASE, businessName: ' Orchid Co ' });
  assert.ok(!result.errors.includes(REQUIRED_APPLICATION));
});

test('application: an unsafe booth count is refused', () => {
  const result = validateVendorApplicationInput({
    ...APPLICATION_BASE,
    indicativeBoothCount: UNSAFE_INTEGER,
  });
  assert.ok(result.errors.includes('indicativeBoothCount must be 1, 2 or 3'));
});

for (const bad of [0, 4, 1e9, 2.5, '2', 'abc', null, undefined, NaN, -1]) {
  test(`application: booth count ${String(bad)} is refused`, () => {
    const result = validateVendorApplicationInput({
      ...APPLICATION_BASE,
      indicativeBoothCount: bad,
    });
    assert.ok(result.errors.includes('indicativeBoothCount must be 1, 2 or 3'));
  });
}

for (const good of [1, 2, 3]) {
  test(`application: booth count ${good} is accepted`, () => {
    const result = validateVendorApplicationInput({
      ...APPLICATION_BASE,
      indicativeBoothCount: good,
    });
    assert.deepEqual(result.errors, []);
  });
}

for (const field of REQUIRED_SUBMISSION_FIELDS) {
  test(`submission: whitespace-only ${field} is refused`, () => {
    const result = validateVendorSubmissionInput({ [field]: '   ' });
    assert.ok(
      result.errors.includes(`${field} is required and must be a non-empty string`),
      result.errors.join('|'),
    );
  });
}

for (const field of ['tableCount', 'chairCount', 'staffCountDay1', 'electricalOutletsRequired']) {
  test(`submission: an unsafe ${field} is refused`, () => {
    const result = validateVendorSubmissionInput({ [field]: UNSAFE_INTEGER });
    assert.ok(result.errors.includes(`${field} must be a non-negative integer`), result.errors.join('|'));
  });
}

test('submission: ordinary whole numbers are accepted', () => {
  const result = validateVendorSubmissionInput({ tableCount: 4, chairCount: 0 });
  assert.ok(!result.errors.some((e) => e.startsWith('tableCount') || e.startsWith('chairCount')));
});

// Lead addition: vendorCategory is de-duplicated and bounded by the enum size.
test('application: a thousand duplicate categories are refused', () => {
  const result = validateVendorApplicationInput({
    ...APPLICATION_BASE,
    vendorCategory: Array.from({ length: 1000 }, () => 'orchids'),
  });
  assert.ok(result.errors.some((e) => e.startsWith('vendorCategory')), result.errors.join('|'));
});

test('application: a single valid category is still accepted', () => {
  const result = validateVendorApplicationInput(APPLICATION_BASE);
  assert.ok(!result.errors.some((e) => e.startsWith('vendorCategory')), result.errors.join('|'));
});

test('submission: a thousand duplicate categories are refused', () => {
  const result = validateVendorSubmissionInput({
    vendorCategory: Array.from({ length: 1000 }, () => 'orchids'),
  });
  assert.ok(result.errors.some((e) => e.startsWith('vendorCategory')), result.errors.join('|'));
});

// Lead addition: bio is optional (vendor-submissions.ts validateBioWordCount), so a blank bio
// must be stored as not provided -- the key is absent -- never as spaces.
test('builder: a whitespace-only bio is stored as not provided', () => {
  const built = buildVendorSubmission(
    { businessName: 'Orchid Co', bio: '   ' } as unknown as VendorSubmissionDraft,
    new Date('2026-12-03T10:00:00Z'),
  );
  assert.equal('bio' in built, false);
});

test('builder: a real bio is stored unchanged', () => {
  const bio = 'Growers of fine orchids';
  const built = buildVendorSubmission(
    { businessName: 'Orchid Co', bio } as unknown as VendorSubmissionDraft,
    new Date('2026-12-03T10:00:00Z'),
  );
  assert.equal(built.bio, bio);
});
