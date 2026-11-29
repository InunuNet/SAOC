import assert from 'node:assert/strict';
import test from 'node:test';

import { describeDuplicatePayment } from './duplicate-payment';

function provider(mapped: string) {
  return { id: 'ozow', mapStatus: () => mapped };
}

const BASE = {
  paymentProvider: provider('paid'), orderId: 'order-1', rawStatus: 'Complete',
};

test('a different payment id on a paid order is flagged as a certain second payment', () => {
  const warning = describeDuplicatePayment({
    ...BASE, orderStatus: 'paid', settledPaymentId: 'pay-1', notificationPaymentId: 'pay-2',
  });
  assert.deepEqual(warning, {
    provider: 'ozow',
    orderId: 'order-1',
    settledPaymentId: 'pay-1',
    notificationPaymentId: 'pay-2',
    distinctPayment: true,
    rawStatus: 'Complete',
  });
});

test('the same payment id again is a redelivery, not a duplicate', () => {
  assert.equal(
    describeDuplicatePayment({
      ...BASE, orderStatus: 'paid', settledPaymentId: 'pay-1', notificationPaymentId: 'pay-1',
    }),
    null,
  );
});

test('a missing id is still reported, but not as a certain second payment', () => {
  const warning = describeDuplicatePayment({
    ...BASE, orderStatus: 'paid', settledPaymentId: null, notificationPaymentId: 'pay-2',
  });
  assert.equal(warning?.distinctPayment, false);
});

test('a non-paid order is not this warning (it has its own log line)', () => {
  assert.equal(
    describeDuplicatePayment({
      ...BASE, orderStatus: 'cancelled', settledPaymentId: 'pay-1', notificationPaymentId: 'pay-2',
    }),
    null,
  );
});

test('the warning carries ids only', () => {
  const warning = describeDuplicatePayment({
    ...BASE, orderStatus: 'paid', settledPaymentId: 'pay-1', notificationPaymentId: 'pay-2',
  });
  assert.deepEqual(Object.keys(warning ?? {}).sort(), [
    'distinctPayment', 'notificationPaymentId', 'orderId', 'provider', 'rawStatus',
    'settledPaymentId',
  ]);
});

test('a notification that is not paid is never a second payment', () => {
  for (const rawStatus of ['Cancelled', 'Abandoned', 'Error', 'PendingInvestigation']) {
    assert.equal(
      describeDuplicatePayment({
        ...BASE, orderStatus: 'paid', settledPaymentId: 'pay-1', notificationPaymentId: 'pay-2',
        paymentProvider: provider('failed'), rawStatus,
      }),
      null,
      rawStatus,
    );
  }
});
