import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatVehicleForDisplay,
  storedVehicleRows,
  validateVehicleEntries,
  VENDOR_VEHICLE_MAX_ROWS,
  VENDOR_VEHICLE_TYPE_OPTIONS,
  vehiclesForDisplay,
} from './vendor-vehicles';

test('seven vehicle types in the form order, at most ten rows', () => {
  assert.deepEqual(
    VENDOR_VEHICLE_TYPE_OPTIONS.map((option) => option.value),
    ['car', 'suv-bakkie', 'panel-van', 'delivery-van', 'truck', 'trailer', 'other'],
  );
  assert.equal(VENDOR_VEHICLE_MAX_ROWS, 10);
});

test('validateVehicleEntries accepts absent, empty and well-formed rows', () => {
  assert.deepEqual(validateVehicleEntries(undefined), []);
  assert.deepEqual(validateVehicleEntries([]), []);
  assert.deepEqual(
    validateVehicleEntries([
      { registrationNumber: 'CA 1', vehicleType: 'car' },
      { registrationNumber: 'GP 1', vehicleType: 'other', vehicleTypeOther: 'Horsebox' },
    ]),
    [],
  );
});

test('validateVehicleEntries names the bare cell key for a bad row', () => {
  const first = (rows: unknown) => validateVehicleEntries(rows)[0]?.split(' ')[0];
  assert.equal(first('CA 1'), 'vehicles');
  assert.equal(first([{ registrationNumber: '', vehicleType: 'car' }]), 'registrationNumber');
  assert.equal(first([{ registrationNumber: 'CA 1' }]), 'vehicleType');
  assert.equal(first([{ registrationNumber: 'CA 1', vehicleType: 'boat' }]), 'vehicleType');
  assert.equal(first([{ registrationNumber: 'CA 1', vehicleType: 'other' }]), 'vehicleTypeOther');
  assert.equal(
    first([{ registrationNumber: '0123456789012345678901234567890', vehicleType: 'car' }]),
    'registrationNumber',
  );
  assert.equal(first(['x']), 'vehicles[0]');
});

test('validateVehicleEntries refuses an eleventh row', () => {
  const row = { registrationNumber: 'CA 1', vehicleType: 'car' };
  assert.deepEqual(validateVehicleEntries(Array.from({ length: 10 }, () => row)), []);
  assert.match(validateVehicleEntries(Array.from({ length: 11 }, () => row))[0], /^vehicles /);
});

test('storedVehicleRows trims the number and nulls the description unless the type is other', () => {
  assert.equal(storedVehicleRows(undefined), undefined);
  assert.deepEqual(
    storedVehicleRows([
      { registrationNumber: ' CA 1 ', vehicleType: 'car', vehicleTypeOther: 'x' },
      { registrationNumber: 'GP 1', vehicleType: 'other', vehicleTypeOther: 'Horsebox' },
    ]),
    [
      { registrationNumber: 'CA 1', vehicleType: 'car', vehicleTypeOther: null },
      { registrationNumber: 'GP 1', vehicleType: 'other', vehicleTypeOther: 'Horsebox' },
    ],
  );
});

test('vehiclesForDisplay prefers the vehicles array over the legacy fields', () => {
  const vehicles = [{ registrationNumber: 'N 1', vehicleType: 'truck', vehicleTypeOther: null }];
  assert.deepEqual(vehiclesForDisplay({ vehicles, carRegistrationNumber: 'IGNORED' }), vehicles);
});

test('vehiclesForDisplay builds rows from the legacy fields in order', () => {
  assert.deepEqual(
    vehiclesForDisplay({
      otherVehicleRegistrationNumber: 'X 9',
      trailerRegistrationNumber: 'CA 2',
      carRegistrationNumber: 'CA 1',
      otherVehicleDescription: 'Horsebox',
    }),
    [
      { registrationNumber: 'CA 1', vehicleType: 'car', vehicleTypeOther: null },
      { registrationNumber: 'CA 2', vehicleType: 'trailer', vehicleTypeOther: null },
      { registrationNumber: 'X 9', vehicleType: 'other', vehicleTypeOther: 'Horsebox' },
    ],
  );
  assert.deepEqual(vehiclesForDisplay({ otherVehicleDescription: 'Horsebox' }), [
    { registrationNumber: '', vehicleType: 'other', vehicleTypeOther: 'Horsebox' },
  ]);
  assert.deepEqual(vehiclesForDisplay({ carRegistrationNumber: '  ' }), []);
  assert.deepEqual(vehiclesForDisplay({}), []);
  assert.deepEqual(vehiclesForDisplay(null), []);
});

test('formatVehicleForDisplay', () => {
  assert.equal(
    formatVehicleForDisplay({ registrationNumber: 'CA 1', vehicleType: 'car', vehicleTypeOther: null }),
    'CA 1 (Car)',
  );
  assert.equal(
    formatVehicleForDisplay({ registrationNumber: 'X 9', vehicleType: 'other', vehicleTypeOther: 'Horsebox' }),
    'X 9 (Other: Horsebox)',
  );
  assert.equal(
    formatVehicleForDisplay({ registrationNumber: '', vehicleType: 'other', vehicleTypeOther: 'Horsebox' }),
    '(Other: Horsebox)',
  );
});
