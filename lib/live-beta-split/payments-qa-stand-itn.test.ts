/**
 * Independent live/beta suite, check 12 (notification side): the vendor stand ITN. The stand
 * order's own stamp fixes the mode; the key set is the order's, never the host's.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import { FAKE_ENV, installStubs, resetState, spyEnv, state, type Json } from './payments-qa-harness';

installStubs();

/* eslint-disable @typescript-eslint/no-require-imports */
const { generateOzowHash, OZOW_NOTIFY_FIELD_ORDER } = require('../ozow') as typeof import('../ozow');
const handler = require('../vendor-stand-payment-notification') as typeof import('../vendor-stand-payment-notification');
const orders = require('../vendor-stand-orders') as typeof import('../vendor-stand-orders');
/* eslint-enable @typescript-eslint/no-require-imports */

const LIVE_KEY = FAKE_ENV['OZOW_PRIVATE_KEY'] as string;
const SANDBOX_KEY = FAKE_ENV['OZOW_SANDBOX_PRIVATE_KEY'] as string;
const SUB = 'sub-1';
const ATTEMPT = 'abcdef0123456789';
const REFERENCE = orders.buildVendorStandOrderReference(SUB, ATTEMPT);

function seed(stamp: unknown): void {
  state.store.seed('vendorStandOrders', SUB, {
    id: SUB,
    vendorSubmissionId: SUB,
    businessName: 'Acme',
    contactEmail: 'a@example.invalid',
    boothSize: 1,
    amount: 3500,
    expectedGatewayAmount: null,
    gateway: 'ozow',
    status: 'pending',
    attemptId: ATTEMPT,
    gatewayPending: null,
    gatewayPaymentId: null,
    ...(stamp === undefined ? {} : { issuedInTestMode: stamp }),
  });
  state.store.seed('vendorSubmissions', SUB, { status: 'approved', businessName: 'Acme', contactEmail: 'a@example.invalid' });
}

function notice(signedWith: string, isTest: string): string {
  const fields: Record<string, string> = {
    SiteCode: 'ANY-SITE',
    TransactionId: 'gateway-tx-1',
    TransactionReference: REFERENCE,
    Amount: '3500.00',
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
  params.set('Hash', generateOzowHash(fields, OZOW_NOTIFY_FIELD_ORDER, signedWith));
  return params.toString();
}

async function deliver(body: string, host = 'beta.saoc.co.za'): Promise<string[]> {
  const spy = spyEnv();
  const fakeFetch: typeof fetch = async (input) => {
    state.fetchCalls.push(String(input));
    return Response.json([{ TransactionReference: REFERENCE, Status: 'Complete', TransactionId: 'gateway-tx-1' }]);
  };
  await handler.POST(
    'ozow',
    new NextRequest(`https://${host}/api/vendors/stand-payment/ozow-itn`, {
      method: 'POST',
      body,
      headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
    }),
    { providerDeps: { env: spy.env, fetch: fakeFetch } } as never,
  );
  return spy.reads;
}

const order = (): Json => state.store.get('vendorStandOrders', SUB) as Json;

beforeEach(() => {
  resetState();
  console.error = () => undefined;
  console.warn = () => undefined;
});

describe('check 12: stand ITN modes', () => {
  test('a live stand order settles on a live-signed IsTest=false notice, on a beta host too', async () => {
    seed(false);
    const reads = await deliver(notice(LIVE_KEY, 'false'), 'beta.saoc.co.za');
    assert.equal(order()['status'], 'paid');
    assert.ok(!reads.some((name) => name.startsWith('OZOW_SANDBOX')), `sandbox names read: ${reads.join()}`);
  });

  test('a sandbox stand order settles on a sandbox-signed IsTest=true notice, on a live host too', async () => {
    seed(true);
    const reads = await deliver(notice(SANDBOX_KEY, 'true'), 'saoc.co.za');
    assert.equal(order()['status'], 'paid');
    assert.ok(!reads.includes('OZOW_PRIVATE_KEY') && !reads.includes('OZOW_SITE_CODE'), reads.join());
  });

  test('settlement fills the submission payment reference when it has none', async () => {
    seed(false);
    await deliver(notice(LIVE_KEY, 'false'));
    const submission = state.store.get('vendorSubmissions', SUB) as Json;
    assert.equal(submission['paymentReceived'], true);
    assert.equal(submission['paymentReference'], REFERENCE);
  });

  test('settlement keeps a payment reference the vendor already typed', async () => {
    seed(false);
    state.store.seed('vendorSubmissions', SUB, {
      status: 'approved',
      businessName: 'Acme',
      contactEmail: 'a@example.invalid',
      paymentReference: 'MY-EFT-REF',
    });
    await deliver(notice(LIVE_KEY, 'false'));
    const submission = state.store.get('vendorSubmissions', SUB) as Json;
    assert.equal(submission['paymentReference'], 'MY-EFT-REF');
  });

  test('a live stand order refuses a sandbox-signed notice', async () => {
    seed(false);
    await deliver(notice(SANDBOX_KEY, 'true'));
    assert.equal(order()['status'], 'pending');
  });

  test('a sandbox stand order refuses a live-signed notice', async () => {
    seed(true);
    await deliver(notice(LIVE_KEY, 'false'), 'saoc.co.za');
    assert.equal(order()['status'], 'pending');
  });

  for (const stamp of ['false', 'true', 0, 1, null, {}]) {
    test(`a malformed stamp ${JSON.stringify(stamp)} is refused with no key name read`, async () => {
      seed(stamp);
      const reads = await deliver(notice(LIVE_KEY, 'false'));
      assert.equal(order()['status'], 'pending');
      assert.deepEqual(
        reads.filter((name) => name.startsWith('OZOW')),
        [],
      );
    });
  }

  test('a valid signature whose IsTest disagrees with the order mode settles nothing', async () => {
    seed(false);
    await deliver(notice(LIVE_KEY, 'true'));
    assert.equal(order()['status'], 'pending');
    seed(true);
    await deliver(notice(SANDBOX_KEY, 'false'));
    assert.equal(order()['status'], 'pending');
  });

  test('a missing stamp is sandbox: a live-signed notice does not settle it', async () => {
    seed(undefined);
    await deliver(notice(LIVE_KEY, 'false'));
    assert.equal(order()['status'], 'pending');
  });

  test('a mismatch is recorded on a paid stand order in any status, changing nothing else', async () => {
    seed(true);
    const ref = state.store.get('vendorStandOrders', SUB) as Json;
    state.store.seed('vendorStandOrders', SUB, { ...ref, status: 'paid', gatewayPaymentId: 'gw-1' });
    const before = JSON.stringify({ ...order(), paymentModeMismatch: undefined });
    await deliver(notice(SANDBOX_KEY, 'false'));
    assert.ok(order()['paymentModeMismatch'], 'recorded');
    assert.equal(order()['status'], 'paid');
    assert.equal(JSON.stringify({ ...order(), paymentModeMismatch: undefined }), before);
  });
});
