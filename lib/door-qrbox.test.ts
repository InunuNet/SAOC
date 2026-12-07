import assert from 'node:assert/strict';
import test from 'node:test';

import { QR_BOX_MIN_SIDE, computeQrBoxSide, qrBoxForViewfinder } from './door-qrbox';

test('zero viewfinder falls back to the library minimum', () => {
  assert.equal(computeQrBoxSide(0, 0), QR_BOX_MIN_SIDE);
  assert.deepEqual(qrBoxForViewfinder(0, 300), { width: 50, height: 50 });
});

test('tiny viewfinder never goes below the minimum', () => {
  assert.equal(computeQrBoxSide(60, 60), QR_BOX_MIN_SIDE);
  assert.equal(computeQrBoxSide(71, 400), QR_BOX_MIN_SIDE);
});

test('non-finite viewfinder values are clamped, not propagated', () => {
  assert.equal(computeQrBoxSide(Number.NaN, 300), QR_BOX_MIN_SIDE);
});

test('normal phone viewfinder keeps 70 percent of the shorter side', () => {
  assert.equal(computeQrBoxSide(360, 360), 251);
  assert.deepEqual(qrBoxForViewfinder(360, 480), { width: 251, height: 251 });
});

test('wide desktop viewfinder uses the shorter side', () => {
  assert.equal(computeQrBoxSide(480, 270), 189);
});
