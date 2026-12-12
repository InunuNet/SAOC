import assert from 'node:assert/strict';
import test from 'node:test';

import { INITIAL_STATE } from './vendor-register-form-initial-state.ts';
import type { VendorRegisterFormState } from './vendor-register-form-payload.ts';
import { validateVendorRegisterFormClientSide } from './vendor-register-form-validation.ts';

const OUTLETS_ERROR = 'electricalOutletsRequired must be a non-negative integer';
const QUANTITY_ERROR = 'quantity is required and must be a positive integer';
const CYLINDER_COUNT_ERROR = 'cylinderCount is required and must be a positive integer';

function power(overrides: Partial<VendorRegisterFormState>): VendorRegisterFormState {
  return { ...INITIAL_STATE, powerRequired: 'true', ...overrides };
}

function electricalRow(quantity: string): VendorRegisterFormState['electricalEquipmentEntries'] {
  return [{ equipment: 'Kettle', quantity, wattage: '2000W', runningTimePerDay: 'All day' }];
}

function foodWithGasRow(cylinderCount: string): VendorRegisterFormState {
  return {
    ...INITIAL_STATE,
    vendorCategory: ['food-beverage-retailer'],
    bringsGasEquipment: 'true',
    gasEquipmentEntries: [
      { equipmentType: 'Stove', gasType: 'LPG', cylinderSize: '9kg', cylinderCount },
    ],
  };
}

// round2 BUG 18: parseInt turned "2.5" into 2 and "1e3" into 1 with no error.
for (const bad of ['2.5', '1e3', '-1', '1,5']) {
  test(`outlets ${JSON.stringify(bad)} is refused`, () => {
    const errors = validateVendorRegisterFormClientSide(power({ electricalOutletsRequired: bad }));
    assert.ok(errors.includes(OUTLETS_ERROR), errors.join('|'));
  });

  test(`equipment quantity ${JSON.stringify(bad)} is refused`, () => {
    const errors = validateVendorRegisterFormClientSide(
      power({ electricalEquipmentEntries: electricalRow(bad) }),
    );
    assert.ok(errors.includes(QUANTITY_ERROR), errors.join('|'));
  });

  test(`cylinder count ${JSON.stringify(bad)} is refused`, () => {
    const errors = validateVendorRegisterFormClientSide(foodWithGasRow(bad));
    assert.ok(errors.includes(CYLINDER_COUNT_ERROR), errors.join('|'));
  });
}

test('whole numbers pass for outlets, quantity and cylinder count', () => {
  const electrical = validateVendorRegisterFormClientSide(
    power({ electricalOutletsRequired: '2', electricalEquipmentEntries: electricalRow('3') }),
  );
  assert.ok(!electrical.includes(OUTLETS_ERROR));
  assert.ok(!electrical.includes(QUANTITY_ERROR));
  assert.ok(!validateVendorRegisterFormClientSide(foodWithGasRow('2')).includes(CYLINDER_COUNT_ERROR));
});

test('zero quantity is refused like the server does', () => {
  const errors = validateVendorRegisterFormClientSide(
    power({ electricalEquipmentEntries: electricalRow('0') }),
  );
  assert.ok(errors.includes(QUANTITY_ERROR));
});

test('blank outlets and untouched blank rows are not errors', () => {
  const errors = validateVendorRegisterFormClientSide(power({}));
  assert.ok(!errors.includes(OUTLETS_ERROR));
  assert.ok(!errors.includes(QUANTITY_ERROR));
});

test('values hidden by their gate are not validated', () => {
  const errors = validateVendorRegisterFormClientSide({
    ...INITIAL_STATE,
    powerRequired: 'false',
    electricalOutletsRequired: '2.5',
    electricalEquipmentEntries: electricalRow('2.5'),
  });
  assert.ok(!errors.includes(OUTLETS_ERROR));
  assert.ok(!errors.includes(QUANTITY_ERROR));
});
