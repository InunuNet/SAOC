// Drives the REAL shared handler with lib/orders mocked: a verified Cancelled releases the hold,
// a verified Complete does not. Run with --experimental-test-module-mocks.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const ordersUrl = new URL('./orders.ts', import.meta.url).href;
const calls = { release: [] as unknown[], paid: [] as unknown[] };
mock.module(ordersUrl, {
  exports: {
    findReservedOrderByPaymentId: async () => ({
      status: 'reserved', amount: 10, orderId: 'o1', expectedGatewayAmount: null,
      expiresAt: null, gateway: 'ozow', gatewayReportedStatus: null,
    }),
    markOrderAndPositionPaidByPaymentId: async (input: unknown) => {
      calls.paid.push(input);
      return { committed: false, reason: 'order-not-reserved' };
    },
    markOrderGatewayVerdictByPaymentId: async () => ({ recorded: true, orderId: 'o1' }),
    markOrderPaymentPendingByPaymentId: async () => ({ committed: false, reason: 'x' }),
    releaseCancelledOrderHoldByPaymentId: async (input: unknown) => {
      calls.release.push(input);
      return { released: true, orderId: 'o1' };
    },
    ORDERS_COLLECTION: 'orders',
  },
});

const { POST } = await import('./tickets-notification');

const MAPPED: Record<string, string> = {
  Complete: 'paid', Cancelled: 'cancelled', Abandoned: 'abandoned', Error: 'failed',
};

function provider(rawStatus: string) {
  return {
    id: 'ozow',
    verifyNotification: async () => ({
      verified: true,
      notification: {
        reference: 'REF1', rawStatus, grossAmount: '10.00', grossAmountCents: 1000,
        gatewayPaymentId: 'T1', sourceIp: null, sourceIpTrusted: true, raw: {},
      },
    }),
    mapStatus: (raw: string) => MAPPED[raw] ?? 'failed',
    confirmNotification: async () => ({ confirmed: true }),
  };
}
const request = { text: async () => 'body', headers: new Headers() };

async function post(rawStatus: string): Promise<number> {
  const original = console.error;
  console.error = () => undefined;
  try {
    // The provider double only implements the members the handler reads.
    const res = await POST(provider(rawStatus) as never, request as never);
    return res.status;
  } finally {
    console.error = original;
  }
}

test('verified Cancelled releases the hold once and still answers 200', async () => {
  calls.release.length = 0;
  assert.equal(await post('Cancelled'), 200);
  assert.equal(calls.release.length, 1);
  const input = calls.release[0] as Record<string, unknown>;
  assert.equal(input.orderId, 'o1');
  assert.equal(input.m_payment_id, 'REF1');
  assert.equal(input.expectedGateway, 'ozow');
});

test('Abandoned and Error do not release the hold', async () => {
  calls.release.length = 0;
  assert.equal(await post('Abandoned'), 200);
  assert.equal(await post('Error'), 200);
  assert.equal(calls.release.length, 0);
});

test('regression: a Complete settles through the paid writer and releases nothing', async () => {
  calls.release.length = 0;
  calls.paid.length = 0;
  await post('Complete');
  assert.equal(calls.paid.length, 1);
  assert.equal(calls.release.length, 0);
});
