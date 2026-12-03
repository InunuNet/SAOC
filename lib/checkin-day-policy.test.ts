import assert from 'node:assert/strict';
import test from 'node:test';

import { decideDayAdmission } from './checkin-day-policy';

// Show window Thu 23 Sept to Sun 26 Sept 2027, SAST.
const WINDOW = {
  startDate: new Date('2027-09-23T00:00:00+02:00'),
  endDate: new Date('2027-09-26T23:59:59+02:00'),
};
const FRIDAY_NOON = new Date('2027-09-24T12:00:00+02:00');
const SATURDAY_NOON = new Date('2027-09-25T12:00:00+02:00');

function decide(ticketType: string, now: Date, checkedInAt: Date | null, checkIns?: object) {
  return decideDayAdmission({
    ticket: {
      ticketType,
      status: checkedInAt ? 'checked-in' : 'paid',
      checkedInAt,
      ...(checkIns ? { checkIns } : {}),
    },
    now,
    window: WINDOW,
    requiresDaySelection: false,
  });
}

test('speakers-partner: admitted again on its second day', () => {
  const decision = decide('speakers-partner', SATURDAY_NOON, FRIDAY_NOON, {
    '2027-09-24': FRIDAY_NOON,
  });
  assert.equal(decision.ok, true);
});

test('speakers-partner: a second scan on the same day is a duplicate', () => {
  const decision = decide('speakers-partner', FRIDAY_NOON, FRIDAY_NOON, {
    '2027-09-24': FRIDAY_NOON,
  });
  assert.equal(decision.ok, false);
  if (!decision.ok) assert.equal(decision.code, 'already-checked-in');
});

test('a single-day ticket type stays a duplicate on a later day', () => {
  const decision = decide('vip', SATURDAY_NOON, FRIDAY_NOON);
  assert.equal(decision.ok, false);
});
