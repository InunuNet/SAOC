// A second payment on an already-paid order stays acknowledged (200, so the gateway stops
// retrying) but is no longer silent: the shared handler (lib/tickets-notification.ts) logs one
// structured error with the order id and both payment ids. Drives the REAL handler with
// lib/orders mocked and a fake payment provider.
//
// Run as: TSX_TSCONFIG_PATH=<repo>/tsconfig.json npx tsx --test --experimental-test-module-mocks \
//   contracts/checks/ticket-path-hardening/check-notification-duplicate-payment.test.mjs

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const ordersUrl = new URL('../../../lib/orders.ts', import.meta.url).href;
const state = { lookup: null };
mock.module(ordersUrl, {
  exports: {
    findReservedOrderByPaymentId: async () => state.lookup,
    markOrderAndPositionPaidByPaymentId: async () => ({ committed: false, reason: 'x' }),
    markOrderPaymentPendingByPaymentId: async () => ({ committed: false, reason: 'x' }),
    ORDERS_COLLECTION: 'orders',
  },
});

const { POST } = await import('../../../lib/tickets-notification.ts');

const MAPPED = {
  Complete: 'paid', Cancelled: 'cancelled', Abandoned: 'abandoned', Error: 'failed',
  PendingInvestigation: 'pending',
};

function provider(gatewayPaymentId, rawStatus = 'Complete') {
  return {
    id: 'ozow',
    verifyNotification: async () => ({
      verified: true,
      notification: {
        reference: 'REF1',
        rawStatus,
        grossAmount: '10.00',
        grossAmountCents: 1000,
        gatewayPaymentId,
        sourceIp: null,
        sourceIpTrusted: true,
        raw: {},
      },
    }),
    mapStatus: (raw) => MAPPED[raw] ?? 'failed',
    confirmNotification: async () => ({ confirmed: true }),
  };
}
const request = { text: async () => 'body', headers: new Headers() };

function captureErrors() {
  const calls = [];
  const original = console.error;
  console.error = (...args) => calls.push(args);
  return { calls, restore: () => { console.error = original; } };
}

test('second payment on a paid order: 200 and one structured warning with ids only', async () => {
  state.lookup = {
    status: 'already-settled', orderStatus: 'paid', orderId: 'o1', gatewayPaymentId: 'T0',
  };
  const logs = captureErrors();
  let res;
  try {
    res = await POST(provider('T1'), request);
  } finally {
    logs.restore();
  }
  assert.equal(res.status, 200);
  assert.equal(logs.calls.length, 1);
  assert.deepEqual(logs.calls[0][1], {
    provider: 'ozow',
    orderId: 'o1',
    settledPaymentId: 'T0',
    notificationPaymentId: 'T1',
    distinctPayment: true,
    rawStatus: 'Complete',
  });
});

test('redelivery of the settled payment stays silent and 200', async () => {
  state.lookup = {
    status: 'already-settled', orderStatus: 'paid', orderId: 'o1', gatewayPaymentId: 'T1',
  };
  const logs = captureErrors();
  let res;
  try {
    res = await POST(provider('T1'), request);
  } finally {
    logs.restore();
  }
  assert.equal(res.status, 200);
  assert.equal(logs.calls.length, 0);
});

for (const rawStatus of ['Cancelled', 'Abandoned', 'Error', 'PendingInvestigation']) {
  test(`${rawStatus} with a new payment id on a paid order: 200 and no warning`, async () => {
    state.lookup = {
      status: 'already-settled', orderStatus: 'paid', orderId: 'o1', gatewayPaymentId: 'T0',
    };
    const logs = captureErrors();
    let res;
    try {
      res = await POST(provider('T2', rawStatus), request);
    } finally {
      logs.restore();
    }
    assert.equal(res.status, 200);
    assert.equal(logs.calls.length, 0);
  });
}
