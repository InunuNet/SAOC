// findReservedOrderByPaymentId on an already-settled order must carry the stored gateway payment
// id and the order id: the duplicate-payment warning in lib/tickets-notification.ts compares
// against them, so dropping either makes every ordinary redelivery look like a second payment.
// Drives the REAL lib/orders.ts with a fake db (no mocks of orders, no network).
//
// Run as: TSX_TSCONFIG_PATH=<repo>/tsconfig.json npx tsx --test \
//   contracts/checks/ticket-path-hardening/check-find-order-settled-shape.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { findReservedOrderByPaymentId } = await import('../../../lib/orders.ts');

function dbWith(docs) {
  const snapshot = { empty: docs.length === 0, docs };
  return {
    collection: () => ({ where: () => ({ limit: () => ({ get: async () => snapshot }) }) }),
  };
}

test('settled order result carries the stored payment id and the doc id', async () => {
  const db = dbWith([{ id: 'doc-7', data: () => ({ status: 'paid', gatewayPaymentId: 'T0' }) }]);
  assert.deepEqual(await findReservedOrderByPaymentId('REF1', { db }), {
    status: 'already-settled', orderStatus: 'paid', gatewayPaymentId: 'T0', orderId: 'doc-7',
  });
});

test('a settled order with no stored payment id yields null', async () => {
  const db = dbWith([{ id: 'doc-8', data: () => ({ status: 'paid' }) }]);
  const result = await findReservedOrderByPaymentId('REF1', { db });
  assert.equal(result.gatewayPaymentId, null);
  assert.equal(result.orderId, 'doc-8');
});
