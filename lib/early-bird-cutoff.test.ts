import assert from 'node:assert/strict';
import test from 'node:test';

import { isWithinEarlyBirdWindow, resolveEffectivePrice } from './checkout-reservation';

const START_OF_DAY = '2027-02-28T00:00:00+02:00';
const END_OF_DAY = '2027-02-28T23:59:59+02:00';
const LAST_SECOND = new Date('2027-02-28T23:59:59+02:00');
const FIRST_SECOND_AFTER = new Date('2027-03-01T00:00:00+02:00');
const MIDDAY_1_MARCH = new Date('2027-03-01T12:00:00+02:00');

for (const [label, cutoff] of [['start of day', START_OF_DAY], ['end of day', END_OF_DAY]] as const) {
  test(`cut-off stored as the ${label}: early bird ends at 23:59:59 SAST on 28 Feb`, () => {
    assert.equal(isWithinEarlyBirdWindow(new Date('2027-02-28T00:00:00+02:00'), cutoff), true);
    assert.equal(isWithinEarlyBirdWindow(LAST_SECOND, cutoff), true);
    assert.equal(isWithinEarlyBirdWindow(FIRST_SECOND_AFTER, cutoff), false);
    assert.equal(isWithinEarlyBirdWindow(MIDDAY_1_MARCH, cutoff), false);
  });
}

test('both stored forms end the price at the same instant', () => {
  const price = (cutoff: string, now: Date) =>
    resolveEffectivePrice({ price: 1200, regularPrice: 1500, earlyBirdCutoff: cutoff, now });
  for (const now of [LAST_SECOND, FIRST_SECOND_AFTER, MIDDAY_1_MARCH]) {
    assert.equal(price(START_OF_DAY, now), price(END_OF_DAY, now));
  }
  assert.equal(price(END_OF_DAY, MIDDAY_1_MARCH), 1500);
  assert.equal(price(END_OF_DAY, LAST_SECOND), 1200);
});

test('regression: no cut-off never restricts, a date-only cut-off keeps its window', () => {
  assert.equal(isWithinEarlyBirdWindow(new Date('2099-01-01T00:00:00Z'), null), true);
  assert.equal(isWithinEarlyBirdWindow(new Date('2099-01-01T00:00:00Z'), undefined), true);
  assert.equal(isWithinEarlyBirdWindow(new Date('2027-07-31T23:59:00Z'), '2027-07-31'), true);
  assert.equal(isWithinEarlyBirdWindow(new Date('2027-08-01T00:00:01Z'), '2027-07-31'), false);
});
