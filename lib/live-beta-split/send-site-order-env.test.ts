/**
 * Split F5, payment-driven send sites: the environment passed to the mail layer is the ORDER's
 * (its own stored stamp), whatever host the webhook or request arrived on. Rows run the real
 * notification handlers over the payments harness (in-memory Firestore, fake keys) with the
 * mail senders replaced by recorders. Ticket confirmation, ticket admin notice, vendor stand
 * admin notice and vendor payment confirmation are covered here; the ticket PDF visit has its
 * access row at the bottom (the route passes access.env, taken from the order).
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import {
  addStubs,
  FAKE_ENV,
  installStubs,
  resetState,
  spyEnv,
  state,
  timestampIn,
  type Json,
} from './payments-qa-harness';

const standMail: Json[] = [];

addStubs({
  '@/lib/vendor-payment-admin-notice': {
    sendVendorPaymentAdminNoticeEmail: async (input: Json) => {
      standMail.push({ kind: 'stand-admin', input });
    },
  },
  '@/lib/vendor-payment-confirmation': {
    sendVendorPaymentConfirmationEmail: async (input: Json) => {
      standMail.push({ kind: 'stand-vendor', input });
    },
  },
});
installStubs();

/* eslint-disable @typescript-eslint/no-require-imports */
const { generateOzowHash, OZOW_NOTIFY_FIELD_ORDER } = require('../ozow') as typeof import('../ozow');
const tickets = require('../tickets-notification') as typeof import('../tickets-notification');
const stand = require('../vendor-stand-payment-notification') as typeof import('../vendor-stand-payment-notification');
const standOrders = require('../vendor-stand-orders') as typeof import('../vendor-stand-orders');
const pdfAccess = require('../ticket-pdf-access') as typeof import('../ticket-pdf-access');
/* eslint-enable @typescript-eslint/no-require-imports */

const LIVE_KEY = FAKE_ENV['OZOW_PRIVATE_KEY'] as string;
const SANDBOX_KEY = FAKE_ENV['OZOW_SANDBOX_PRIVATE_KEY'] as string;
const LIVE_HOST = 'saoc.co.za';
const BETA_HOST = 'beta.saoc.co.za';
const TICKET_REFERENCE = 'REF-ENV-0001';
const ORDER_ID = 'order-env-1';
const SUB = 'sub-env-1';
const ATTEMPT = 'abcdef0123456789';
const STAND_REFERENCE = standOrders.buildVendorStandOrderReference(SUB, ATTEMPT);

function signedBody(reference: string, amount: string, key: string, isTest: string): string {
  const fields: Record<string, string> = {
    SiteCode: 'ANY-SITE',
    TransactionId: 'gateway-tx-1',
    TransactionReference: reference,
    Amount: amount,
    Status: 'Complete',
    Optional1: '',
    Optional2: '',
    Optional3: '',
    Optional4: '',
    Optional5: '',
    CurrencyCode: 'ZAR',
    IsTest: isTest,
    StatusMessage: '',
  };
  const params = new URLSearchParams(fields);
  params.set('Hash', generateOzowHash(fields, OZOW_NOTIFY_FIELD_ORDER, key));
  return params.toString();
}

function fakeFetchFor(reference: string): typeof fetch {
  return async () => Response.json([{ TransactionReference: reference, Status: 'Complete', TransactionId: 'gateway-tx-1' }]);
}

async function deliverTicket(stamp: boolean, host: string): Promise<void> {
  state.store.seed('orders', ORDER_ID, {
    m_payment_id: TICKET_REFERENCE,
    status: 'reserved',
    amount: 10,
    expectedGatewayAmount: null,
    gateway: 'ozow',
    buyerEmail: 'buyer@example.invalid',
    buyerName: 'Buyer',
    recoveryToken: 'tok',
    expiresAt: timestampIn(60_000),
    gatewayReportedStatus: null,
    issuedInTestMode: stamp,
  });
  state.store.seed('tickets', 'pos-1', {
    orderId: ORDER_ID,
    bookingRef: 'BK-1',
    attendeeName: 'A',
    ticketType: 'day-visitor',
    chosenDay: null,
    status: 'reserved',
  });
  const body = signedBody(TICKET_REFERENCE, '10.00', stamp ? SANDBOX_KEY : LIVE_KEY, stamp ? 'true' : 'false');
  await tickets.POST(
    'ozow',
    new NextRequest(`https://${host}/api/tickets/ozow-itn`, {
      method: 'POST',
      body,
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
    }),
    { env: spyEnv().env, fetch: fakeFetchFor(TICKET_REFERENCE) },
  );
}

async function deliverStand(stamp: boolean, host: string): Promise<void> {
  state.store.seed('vendorStandOrders', SUB, {
    id: SUB,
    vendorSubmissionId: SUB,
    businessName: 'Acme',
    contactEmail: 'a@example.invalid',
    boothSize: 1,
    amount: 1160,
    expectedGatewayAmount: null,
    gateway: 'ozow',
    status: 'pending',
    attemptId: ATTEMPT,
    gatewayPending: null,
    gatewayPaymentId: null,
    issuedInTestMode: stamp,
  });
  state.store.seed('vendorSubmissions', SUB, {
    status: 'approved',
    businessName: 'Acme',
    contactPersonName: 'Pat',
    contactEmail: 'a@example.invalid',
  });
  const body = signedBody(STAND_REFERENCE, '1160.00', stamp ? SANDBOX_KEY : LIVE_KEY, stamp ? 'true' : 'false');
  await stand.POST(
    'ozow',
    new NextRequest(`https://${host}/api/vendors/stand-payment/ozow-itn`, {
      method: 'POST',
      body,
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
    }),
    { providerDeps: { env: spyEnv().env, fetch: fakeFetchFor(STAND_REFERENCE) } } as never,
  );
}

beforeEach(() => {
  resetState();
  standMail.length = 0;
  console.error = () => undefined;
  console.warn = () => undefined;
});

const CASES: Array<{ stamp: boolean; env: 'live' | 'beta'; otherHost: string; origin: string }> = [
  { stamp: true, env: 'beta', otherHost: LIVE_HOST, origin: `https://${'beta.saoc.co.za'}` },
  { stamp: false, env: 'live', otherHost: BETA_HOST, origin: `https://${'saoc.co.za'}` },
];

describe('payment-driven send sites take the order environment, not the request host', () => {
  for (const { stamp, env, otherHost, origin } of CASES) {
    test(`ticket confirmation and admin notice: a ${env} order delivered on the other host mails as ${env}`, async () => {
      await deliverTicket(stamp, otherHost);
      const receipt = state.mail.find((mail) => mail['kind'] === 'receipt');
      const admin = state.mail.find((mail) => mail['kind'] === 'admin');
      assert.ok(receipt && admin, 'both mails sent');
      assert.equal((receipt['input'] as Json)['env'], env);
      assert.equal((admin['input'] as Json)['env'], env);
      assert.equal((admin['input'] as Json)['adminUrl'], `${origin}/admin/tickets`);
    });

    test(`vendor stand notices: a ${env} stand order delivered on the other host mails as ${env}`, async () => {
      await deliverStand(stamp, otherHost);
      const adminNotice = standMail.find((mail) => mail['kind'] === 'stand-admin');
      const vendorReceipt = standMail.find((mail) => mail['kind'] === 'stand-vendor');
      assert.ok(adminNotice && vendorReceipt, 'both stand mails sent');
      assert.equal((adminNotice['input'] as Json)['env'], env);
      assert.equal((adminNotice['input'] as Json)['reviewUrl'], `${origin}/admin/vendors`);
      assert.equal((vendorReceipt['input'] as Json)['env'], env);
    });
  }

  test('a stand order stamped malformed is refused before any mail: nothing sent, no defaulted environment', async () => {
    state.store.seed('vendorStandOrders', SUB, {
      id: SUB,
      vendorSubmissionId: SUB,
      businessName: 'Acme',
      contactEmail: 'a@example.invalid',
      boothSize: 1,
      amount: 1160,
      expectedGatewayAmount: null,
      gateway: 'ozow',
      status: 'pending',
      attemptId: ATTEMPT,
      gatewayPending: null,
      gatewayPaymentId: null,
      issuedInTestMode: 'false',
    });
    state.store.seed('vendorSubmissions', SUB, { status: 'approved', businessName: 'Acme', contactPersonName: 'Pat', contactEmail: 'a@example.invalid' });
    await stand.POST(
      'ozow',
      new NextRequest(`https://${BETA_HOST}/api/vendors/stand-payment/ozow-itn`, {
        method: 'POST',
        body: signedBody(STAND_REFERENCE, '1160.00', LIVE_KEY, 'false'),
        headers: { host: BETA_HOST, 'content-type': 'application/x-www-form-urlencoded' },
      }),
      { providerDeps: { env: spyEnv().env, fetch: fakeFetchFor(STAND_REFERENCE) } } as never,
    );
    assert.equal(standMail.length, 0);
    assert.equal((state.store.get('vendorStandOrders', SUB) as Json)['status'], 'pending');
  });
});

describe('ticket PDF visit: the printed show host follows the order, not the request', () => {
  for (const env of ['live', 'beta'] as const) {
    test(`a ${env} order resolves to access.env ${env}`, async () => {
      const result = await pdfAccess.authoriseTicketPdfRequest(
        { ref: 'REF', position: null },
        {
          getConfirmedOrder: async () => ({
            reference: 'REF',
            positions: [{ bookingRef: 'BK-1' }],
            env,
          }),
        },
      );
      assert.ok(result.ok);
      assert.equal(result.env, env);
    });
  }
});
