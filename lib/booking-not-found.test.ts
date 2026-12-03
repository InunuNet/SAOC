import assert from 'node:assert/strict';
import test from 'node:test';

import { isBookingNotFoundForStatus } from './booking-not-found';

test('no ticket status is a booking that was not found', () => {
  assert.equal(isBookingNotFoundForStatus(null), true);
});

test('a paid or checked-in ticket with no matching order is not found, not "confirming"', () => {
  assert.equal(isBookingNotFoundForStatus('paid'), true);
  assert.equal(isBookingNotFoundForStatus('checked-in'), true);
});

test('regression: a reserved ticket keeps the poller', () => {
  assert.equal(isBookingNotFoundForStatus('reserved'), false);
});
