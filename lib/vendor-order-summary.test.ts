import assert from 'node:assert/strict';
import test from 'node:test';

import { buildVendorOrderSummary, STAND_COUNT_BY_SIZE_VALUE } from './vendor-order-summary';
import type { VendorStandPriceQuote } from './vendor-stand-price-quote';

const QUOTES: VendorStandPriceQuote[] = [
  { size: 1, amount: 1000, amountCents: 100000, regularAmount: 1200 },
  { size: 2, amount: 1900, amountCents: 190000, regularAmount: null },
  { size: 3, amount: 2700, amountCents: 270000, regularAmount: null },
];

const BASE = { boothSize: '', tableCount: '', chairCount: '' };

test('nothing chosen gives no lines and no total', () => {
  const summary = buildVendorOrderSummary(BASE, QUOTES);
  assert.deepEqual(summary.lines, []);
  assert.equal(summary.totalCents, null);
});

test('a stand size is priced from the server quote, with the early-bird regular price', () => {
  const summary = buildVendorOrderSummary({ ...BASE, boothSize: 'single' }, QUOTES);
  assert.equal(summary.totalCents, 100000);
  assert.equal(summary.lines[0].regularUnitAmountCents, 120000);
  const double = buildVendorOrderSummary({ ...BASE, boothSize: 'double' }, QUOTES);
  assert.equal(double.totalCents, 190000);
  assert.equal(double.lines[0].regularUnitAmountCents, null);
});

test('tables at R400 and chairs at R80 are priced into the total', () => {
  const summary = buildVendorOrderSummary(
    { boothSize: 'triple', tableCount: '2', chairCount: '4' },
    QUOTES,
  );
  assert.equal(summary.totalCents, 382000);
  assert.deepEqual(summary.unpricedLineKeys, []);
  assert.equal(summary.lines[1].quantity, 2);
  assert.equal(summary.lines[1].unitAmountCents, 40000);
  assert.equal(summary.lines[1].lineAmountCents, 80000);
  assert.equal(summary.lines[2].lineAmountCents, 32000);
});

test('zero, blank and non-numeric counts add no line', () => {
  for (const raw of ['0', '', ' ', 'abc', '-1', '1.5']) {
    const summary = buildVendorOrderSummary({ ...BASE, tableCount: raw, chairCount: raw }, QUOTES);
    assert.deepEqual(summary.lines, [], raw);
  }
});

test('without quotes the stand line has no amount and the total stays null', () => {
  for (const quotes of [null, undefined]) {
    const summary = buildVendorOrderSummary({ ...BASE, boothSize: 'single' }, quotes);
    assert.equal(summary.totalCents, null);
    assert.deepEqual(summary.unpricedLineKeys, ['stand']);
  }
});

test('stand counts follow the size value', () => {
  assert.deepEqual(STAND_COUNT_BY_SIZE_VALUE, { single: 1, double: 2, triple: 3 });
});
