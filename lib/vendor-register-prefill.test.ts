import assert from 'node:assert/strict';
import test from 'node:test';

import { INITIAL_STATE } from './vendor-register-form-initial-state';
import { buildVendorRegisterPrefill } from './vendor-register-prefill';

test('the application answers become starting values for the registration form', () => {
  const prefill = buildVendorRegisterPrefill({
    businessName: 'Cape Orchids',
    tradingName: ' Cape Orchid Nursery ',
    contactPersonName: 'Anna Smit',
    contactEmail: 'anna@example.co.za',
    contactCellPhone: '+27821234567',
    vendorCategory: ['orchids', 'succulents'],
    indicativeBoothCount: 2,
  });
  assert.deepEqual(prefill, {
    tradingName: 'Cape Orchid Nursery',
    contactPersonName: 'Anna Smit',
    contactEmail: 'anna@example.co.za',
    contactCellPhone: '+27821234567',
    vendorCategory: ['orchids', 'succulents'],
  });
});

test('blank, wrong-typed and unknown values are left out, never invented', () => {
  const prefill = buildVendorRegisterPrefill({
    tradingName: '   ',
    contactPersonName: 42,
    contactEmail: null,
    vendorCategory: ['orchids', 'not-a-category', 7],
  });
  assert.deepEqual(prefill, { vendorCategory: ['orchids'] });
  assert.deepEqual(buildVendorRegisterPrefill({ vendorCategory: ['nope'] }), {});
  assert.deepEqual(buildVendorRegisterPrefill({}), {});
});

test('a saved draft state wins over the prefill when spread over it', () => {
  const prefill = buildVendorRegisterPrefill({ contactPersonName: 'Anna Smit' });
  const start = { ...INITIAL_STATE, ...prefill };
  assert.equal(start.contactPersonName, 'Anna Smit');
  const restored = { ...start, ...{ ...INITIAL_STATE, contactPersonName: 'Anna S.' } };
  assert.equal(restored.contactPersonName, 'Anna S.');
});
