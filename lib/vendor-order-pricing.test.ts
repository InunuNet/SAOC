import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VENDOR_CHAIR_PRICE_ZAR_CENTS,
  VENDOR_EXTRA_ITEM_MAX_COUNT,
  VENDOR_TABLE_PRICE_ZAR_CENTS,
  priceVendorOrder,
} from './vendor-order-pricing';

test('constants are R400, R80 and a cap of 50', () => {
  assert.equal(VENDOR_TABLE_PRICE_ZAR_CENTS, 40000);
  assert.equal(VENDOR_CHAIR_PRICE_ZAR_CENTS, 8000);
  assert.equal(VENDOR_EXTRA_ITEM_MAX_COUNT, 50);
});

test('no stand and no extras gives no lines and a null total', () => {
  const result = priceVendorOrder({
    standCount: null,
    standUnitAmountCents: null,
    tableCount: 0,
    chairCount: 0,
  });
  assert.deepEqual(result.lines, []);
  assert.equal(result.totalCents, null);
});

test('stand, tables and chairs sum in integer cents', () => {
  const result = priceVendorOrder({
    standCount: 2,
    standUnitAmountCents: 650000,
    tableCount: 3,
    chairCount: 7,
  });
  assert.equal(result.totalCents, 650000 + 3 * 40000 + 7 * 8000);
  assert.deepEqual(
    result.lines.map((line) => line.key),
    ['stand', 'tables', 'chairs'],
  );
});

test('an unpriced stand makes the total null', () => {
  const result = priceVendorOrder({
    standCount: 1,
    standUnitAmountCents: null,
    tableCount: 1,
    chairCount: 0,
  });
  assert.equal(result.totalCents, null);
});

test('zero counts add no line', () => {
  const result = priceVendorOrder({
    standCount: 1,
    standUnitAmountCents: 350000,
    tableCount: 0,
    chairCount: 2,
  });
  assert.deepEqual(
    result.lines.map((line) => line.key),
    ['stand', 'chairs'],
  );
  assert.equal(result.totalCents, 366000);
});
