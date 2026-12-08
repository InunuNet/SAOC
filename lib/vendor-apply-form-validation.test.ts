import assert from 'node:assert/strict';
import test from 'node:test';

import {
  humaniseVendorApplyError,
  validateVendorApplyFormClientSide,
  type VendorApplyFormValues,
} from './vendor-apply-form-validation.ts';

const BOOTH_ERROR = 'indicativeBoothCount must be 1, 2 or 3';
const BASE: VendorApplyFormValues = {
  businessName: 'Orchid Co',
  tradingName: '',
  contactPersonName: 'A Person',
  contactEmail: 'a@example.test',
  contactCellPhone: '+27821234567',
  vendorCategory: ['orchids'],
  indicativeBoothCount: '1',
};

for (const bad of ['0', '4', '1000000000', '1e9', '2.5', 'abc', '', '-1']) {
  test(`apply form: stand count "${bad}" is refused`, () => {
    const errors = validateVendorApplyFormClientSide({ ...BASE, indicativeBoothCount: bad });
    assert.ok(errors.includes(BOOTH_ERROR), errors.join('|'));
  });
}

for (const good of ['1', '2', '3', ' 3 ']) {
  test(`apply form: stand count "${good}" is accepted`, () => {
    const errors = validateVendorApplyFormClientSide({ ...BASE, indicativeBoothCount: good });
    assert.ok(!errors.includes(BOOTH_ERROR), errors.join('|'));
  });
}

test('apply form: the stand count error reads as a plain instruction', () => {
  assert.equal(humaniseVendorApplyError(BOOTH_ERROR), 'Choose 1, 2 or 3 booths.');
});
