import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { INITIAL_STATE } from '../../lib/vendor-register-form-initial-state';
import { VendorVehicleFields } from './VendorBoothFieldset';

const noop = () => {};
const SERVER_OTHER_VEHICLE_MAX = 100; // lib/vendor-vehicles.ts
const SERVER_REGISTRATION_MAX = 30; // lib/vendor-vehicles.ts

function render(vehicles: typeof INITIAL_STATE.vehicles): string {
  return renderToStaticMarkup(
    createElement(VendorVehicleFields, {
      state: { ...INITIAL_STATE, vehicles },
      onFieldChange: noop,
      disabled: false,
    }),
  );
}

// round2 BUG 5: the browser limit must equal the server limit. Round 1 F5: the limits now sit on
// the vehicle rows.
test('vehicle row inputs stop at the server limits', () => {
  const html = render([
    { registrationNumber: 'CA 1', vehicleType: 'other', vehicleTypeOther: '' },
  ]);
  const tags = html.match(/<input\b[^>]*>/g) ?? [];
  const other = tags.find((tag) => tag.includes('vehicles-0-vehicleTypeOther'));
  const registration = tags.find((tag) => tag.includes('vehicles-0-registrationNumber'));
  assert.ok(other, 'other vehicle description input not found');
  assert.ok(registration, 'registration input not found');
  assert.match(other, new RegExp(`maxLength="${SERVER_OTHER_VEHICLE_MAX}"`, 'i'));
  assert.match(registration, new RegExp(`maxLength="${SERVER_REGISTRATION_MAX}"`, 'i'));
});

test('one empty vehicle row shows, with no description input and no remove button', () => {
  const html = render([]);
  assert.ok(html.includes('vendor-register-vehicles-0-registrationNumber'));
  assert.ok(!html.includes('vehicles-0-vehicleTypeOther'));
  assert.ok(!html.includes('Remove vehicle'));
  assert.ok(html.includes('+ Add another vehicle'));
});

test('the add button is hidden at ten rows and later rows can be removed', () => {
  const rows = Array.from({ length: 10 }, () => ({
    registrationNumber: 'CA 1',
    vehicleType: 'car',
    vehicleTypeOther: '',
  }));
  const html = render(rows);
  assert.ok(!html.includes('+ Add another vehicle'));
  assert.ok(html.includes('aria-label="Remove vehicle 2"'));
  assert.ok(!html.includes('aria-label="Remove vehicle 1"'));
});

test('the legacy single-purpose vehicle inputs are gone', () => {
  const html = render([]);
  for (const legacy of ['carRegistrationNumber', 'loadInSlot', 'otherVehicleDescription']) {
    assert.ok(!html.includes(legacy), `${legacy} still rendered`);
  }
});
