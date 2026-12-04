import assert from 'node:assert/strict';
import test from 'node:test';

import { isBookingNotFoundForStatus, resolveMissingOrder } from './booking-not-found';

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

test('race: order read null before settlement, status paid after: the fresh read finds the order', async () => {
  const order = { id: 'o1' };
  let reads = 0;
  const outcome = await resolveMissingOrder('paid', async () => {
    reads += 1;
    return order;
  });
  assert.deepEqual(outcome, { kind: 'order', order });
  assert.equal(reads, 1);
});

test('genuine not found: paid ticket and still no order on the fresh read', async () => {
  assert.deepEqual(await resolveMissingOrder('paid', async () => null), { kind: 'not-found' });
  assert.deepEqual(await resolveMissingOrder('checked-in', async () => null), { kind: 'not-found' });
});

test('no status is not found without a second read; reserved keeps the poller', async () => {
  const never = async () => {
    throw new Error('must not read');
  };
  assert.deepEqual(await resolveMissingOrder(null, never), { kind: 'not-found' });
  assert.deepEqual(await resolveMissingOrder('reserved', never), { kind: 'poll' });
});
