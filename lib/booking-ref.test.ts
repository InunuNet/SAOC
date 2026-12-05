import assert from 'node:assert/strict';
import test from 'node:test';

import { BOOKING_REF_PREFIX, generateBookingRef, normalizeManualBookingRef } from './booking-ref';

test('a generated reference is unchanged by normalisation', () => {
  const ref = generateBookingRef();
  assert.equal(normalizeManualBookingRef(ref), ref);
});

test('lower case is upper-cased', () => {
  assert.equal(normalizeManualBookingRef('saoc-2027-abcd2345efgh'), 'SAOC-2027-ABCD2345EFGH');
});

test('O, I and L in the random segment map to 0, 1 and 1', () => {
  assert.equal(normalizeManualBookingRef('SAOC-2027-OIL000000000'), 'SAOC-2027-011000000000');
});

test('the segment is accepted without its prefix', () => {
  assert.equal(normalizeManualBookingRef(' abcd2345efgh '), `${BOOKING_REF_PREFIX}ABCD2345EFGH`);
  assert.equal(normalizeManualBookingRef('oabcd2345efg'), `${BOOKING_REF_PREFIX}0ABCD2345EFG`);
});

test('the O in the prefix is never rewritten', () => {
  assert.equal(normalizeManualBookingRef('SAOC-2027-ABCD2345EFGH'), 'SAOC-2027-ABCD2345EFGH');
});

test('input that is not a 12-character segment is only upper-cased', () => {
  assert.equal(normalizeManualBookingRef('abc'), 'ABC');
});
