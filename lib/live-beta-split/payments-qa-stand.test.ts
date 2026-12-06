/**
 * Independent live/beta suite, check 12: the vendor stand payment initiate route obeys the same
 * mode rules as tickets. Real route + real lib/deploy-env, lib/payments, lib/vendor-stand-*.
 * Replaced edges: Firestore (in-memory), secrets (fake keys), show window, next/headers.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import { FAKE_ENV, addStubs, installStubs, resetState, spyEnv, state } from './payments-qa-harness';

const routeEnv = spyEnv();
/** Runs between the route's pre-transaction read and its transaction, to stage a race. */
const hooks: { beforeTransaction: (() => void) | null } = { beforeTransaction: null };
addStubs({
  '@/lib/secrets': { getSecret: (name: string) => process.env[name], secretsEnv: () => routeEnv.env },
  '../firebase-admin.ts': { initAdmin: () => ({}) },
  '@/lib/show-window-lookup': {
    resolveShowWindowLookup: async () => {
      hooks.beforeTransaction?.();
      return () => ({ startDate: new Date('2027-09-23T00:00:00+02:00') });
    },
  },
});
installStubs();

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require('../../app/api/vendors/stand-payment/initiate/route') as typeof import('../../app/api/vendors/stand-payment/initiate/route');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const tokenMod = require('../vendor-stand-payment-token') as typeof import('../vendor-stand-payment-token');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pricing = require('../vendor-stand-pricing') as typeof import('../vendor-stand-pricing');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const deployEnv = require('../deploy-env') as typeof import('../deploy-env');

const SECRET = 'fake-stand-token-secret';
const SUB = 'sub-1';
const savedFlag = process.env['LIVE_PAYMENTS_ENABLED'];
const savedSecret = process.env['VENDOR_STAND_PAYMENT_TOKEN_SECRET'];
let ipCounter = 0;

function amountCents(): number {
  const now = new Date();
  const cutoff = pricing.deriveVendorStandEarlyBirdCutoffIso(new Date('2027-09-23T00:00:00+02:00'));
  const resolved = pricing.resolveVendorStandPrice(1, now, cutoff);
  assert.ok(resolved.ok);
  return Math.round(resolved.amount * 100);
}

// Views-side rule (spec.md, record visibility): a vendor submission is LIVE only when stamped exactly
// 'live'; a missing stamp is a beta record and a live host does not see it. These rows were written
// for a live host that sees its own submission, so a live host gets a submission stamped 'live'.
// The edge itself (an unstamped submission on a live host) is pinned by its own row below.
const LIVE_HOSTS = ['saoc.co.za', 'nos.saoc.co.za'];
function setHost(host: string | null): void {
  state.headers = host ? { host } : {};
  if (host !== null && LIVE_HOSTS.includes(host)) seedSubmission({ deployEnv: 'live' });
}

function seedSubmission(extra: Record<string, unknown>): void {
  state.store.seed('vendorSubmissions', SUB, { status: 'approved', businessName: 'Acme', contactEmail: 'a@example.com', ...extra });
}

async function initiate(): Promise<Response> {
  const { token } = tokenMod.mintVendorStandPaymentToken({ vendorSubmissionId: SUB, secret: SECRET, now: new Date() });
  ipCounter += 1;
  return route.POST(
    new NextRequest('http://localhost/api/vendors/stand-payment/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.${ipCounter >> 8}.${ipCounter & 255}` },
      body: JSON.stringify({ token, boothSize: 1, expectedAmountCents: amountCents() }),
    }),
  );
}

function order(): Record<string, unknown> | undefined {
  return state.store.get('vendorStandOrders', SUB);
}

beforeEach(() => {
  hooks.beforeTransaction = null;
  resetState();
  process.env['VENDOR_STAND_PAYMENT_TOKEN_SECRET'] = SECRET;
  state.store.seed('vendorSubmissions', SUB, { status: 'approved', businessName: 'Acme', contactEmail: 'a@example.com' });
  state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'ozow' });
  Object.assign(routeEnv.env, FAKE_ENV);
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
  else process.env['LIVE_PAYMENTS_ENABLED'] = savedFlag;
  if (savedSecret === undefined) delete process.env['VENDOR_STAND_PAYMENT_TOKEN_SECRET'];
  else process.env['VENDOR_STAND_PAYMENT_TOKEN_SECRET'] = savedSecret;
});

describe('check 12: stand payment initiate', () => {
  const refused: Array<[string, string | undefined, string | null]> = [
    ['unknown host, flag on', 'true', 'evil.example.com'],
    ['no host, flag on', 'true', null],
    ['live host, flag unset', undefined, 'saoc.co.za'],
    ['live host, flag TRUE', 'TRUE', 'saoc.co.za'],
    ['live nos host, flag 1', '1', 'nos.saoc.co.za'],
  ];
  for (const [label, flag, host] of refused) {
    test(`${label}: 500, no stand order written`, async () => {
      if (flag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
      else process.env['LIVE_PAYMENTS_ENABLED'] = flag;
      setHost(host);
      const response = await initiate();
      assert.equal(response.status, 500);
      assert.equal(order(), undefined);
      assert.equal(state.store.writes.length, 0);
    });
  }

  test('live (flag true): stamp false, ozow, live key, live notify and return hosts', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'payfast' });
    state.store.seed('adminSettings', 'ozowSandboxTestMode', { enabled: true });
    setHost('saoc.co.za');
    const response = await initiate();
    assert.equal(response.status, 200);
    const body = (await response.json()) as { fields: Record<string, string>; providerId: string };
    assert.equal(body.providerId, 'ozow');
    assert.equal(order()?.['issuedInTestMode'], false);
    assert.equal(order()?.['gateway'], 'ozow');
    assert.equal(body.fields['IsTest'], 'false');
    assert.equal(body.fields['SiteCode'], FAKE_ENV['OZOW_SITE_CODE']);
    assert.equal(order()?.['expectedGatewayAmount'], null, 'the R0.01 override never applies on live');
    const live = deployEnv.originsFor('live').nos;
    assert.ok(body.fields['NotifyUrl'].startsWith(live), body.fields['NotifyUrl']);
    assert.ok(body.fields['SuccessUrl'].startsWith(live), body.fields['SuccessUrl']);
  });

  test('live (flag true): an UNSTAMPED submission is a beta record, so the live host refuses it with the 403 and nothing is written or charged', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    setHost('saoc.co.za');
    seedSubmission({}); // no deployEnv: legacy = beta
    const response = await initiate();
    assert.equal(response.status, 403);
    assert.equal(order(), undefined, 'no stand order created');
    assert.equal(state.store.writes.length, 0, 'nothing written');
    assert.deepEqual(state.fetchCalls, [], 'no gateway call, nothing charged');
  });

  test('beta: stamp true, sandbox key, beta notify host', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    setHost('beta.saoc.co.za');
    const response = await initiate();
    assert.equal(response.status, 200);
    const body = (await response.json()) as { fields: Record<string, string> };
    assert.equal(order()?.['issuedInTestMode'], true);
    assert.equal(body.fields['IsTest'], 'true');
    assert.equal(body.fields['SiteCode'], FAKE_ENV['OZOW_SANDBOX_SITE_CODE']);
    const beta = deployEnv.originsFor('beta').nos;
    assert.ok(body.fields['NotifyUrl'].startsWith(beta), body.fields['NotifyUrl']);
  });

  test('beta never overwrites a live-stamped order', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    state.store.seed('vendorStandOrders', SUB, { status: 'pending', issuedInTestMode: false, attemptId: 'live-attempt' });
    setHost('beta.saoc.co.za');
    const response = await initiate();
    assert.equal(response.status, 403);
    assert.equal(order()?.['attemptId'], 'live-attempt');
    assert.equal(order()?.['issuedInTestMode'], false);
  });

  test('beta refuses a paid live-stamped order with the generic refusal (never "already paid") and leaves it intact', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    state.store.seed('vendorStandOrders', SUB, { status: 'paid', issuedInTestMode: false, attemptId: 'live-attempt' });
    setHost('beta.saoc.co.za');
    const response = await initiate();
    assert.equal(response.status, 403);
    assert.equal(order()?.['status'], 'paid');
    assert.equal(state.store.writes.length, 0);
  });

  for (const stamp of [true, undefined]) {
    test(`live treats a paid order stamped ${String(stamp)} as absent and replaces it`, async () => {
      process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
      state.store.seed('vendorStandOrders', SUB, { status: 'paid', issuedInTestMode: stamp, attemptId: 'sandbox-attempt' });
      setHost('saoc.co.za');
      const response = await initiate();
      assert.equal(response.status, 200);
      assert.equal(order()?.['status'], 'pending');
      assert.equal(order()?.['issuedInTestMode'], false);
    });
  }

  test('live refuses its own paid order', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    state.store.seed('vendorStandOrders', SUB, { status: 'paid', issuedInTestMode: false, attemptId: 'a' });
    setHost('saoc.co.za');
    assert.equal((await initiate()).status, 409);
    assert.equal(order()?.['status'], 'paid');
  });

  for (const [label, flag, host] of [
    ['beta', undefined, 'beta.saoc.co.za'],
    ['live', 'true', 'saoc.co.za'],
  ] as const) {
    for (const status of ['pending', 'paid']) {
      for (const stamp of [null, 'false', 'true', 0, 1, {}, []]) {
        test(`${label}: a ${status} stand order with the malformed stamp ${JSON.stringify(stamp)} is nobody's: refused, nothing written`, async () => {
          if (flag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
          else process.env['LIVE_PAYMENTS_ENABLED'] = flag;
          state.store.seed('vendorStandOrders', SUB, { status, issuedInTestMode: stamp, attemptId: 'old-attempt', gatewayPending: null });
          const before = JSON.stringify(order());
          setHost(host);
          const warnings: unknown[][] = [];
          const savedWarn = console.warn;
          console.warn = (...args: unknown[]) => void warnings.push(args);
          let response: Response;
          try {
            response = await initiate();
          } finally {
            console.warn = savedWarn;
          }
          assert.equal(response.status, 403, 'the existing generic refusal');
          assert.equal(state.store.writes.length, 0);
          const malformed = warnings.filter((args) => String(args[0]).includes('malformed environment stamp'));
          assert.equal(malformed.length, 1, 'one warning');
          assert.equal(malformed[0][0], '[vendors/stand-payment/initiate] Stand order has a malformed environment stamp; refused.');
          assert.deepEqual(malformed[0][1], { vendorSubmissionId: SUB }, 'only the submission id');
          assert.equal(JSON.stringify(order()), before);
        });
      }
    }
  }

  // Decision table: a stand order of ANOTHER environment (NOT-YOURS) gets one identical generic
  // refusal whatever its status, so the response never says whether the other environment has an
  // order, or whether it was paid.
  describe('NOT-YOURS: byte-identical generic refusal', () => {
    async function snapshotOf(response: Response): Promise<string> {
      return JSON.stringify({
        status: response.status,
        contentType: response.headers.get('content-type'),
        body: await response.text(),
      });
    }

    function reseed(): void {
      resetState();
      state.store.seed('vendorSubmissions', SUB, { status: 'approved', businessName: 'Acme', contactEmail: 'a@example.com' });
      state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'ozow' });
      Object.assign(routeEnv.env, FAKE_ENV);
      process.env['VENDOR_STAND_PAYMENT_TOKEN_SECRET'] = SECRET;
      setHost('beta.saoc.co.za');
    }

    const statuses: Array<[string, Record<string, unknown>]> = [
      ['pending', { status: 'pending', gatewayPending: null }],
      ['pending, hold expired', { status: 'pending', gatewayPending: { at: '2000-01-01T00:00:00.000Z' } }],
      ['expired', { status: 'expired' }],
      ['paid', { status: 'paid', paidAt: '2027-01-01T00:00:00.000Z' }],
      ['failed', { status: 'failed' }],
    ];

    test('a beta initiate on a live stand order: same status and same bytes for every order status', async () => {
      delete process.env['LIVE_PAYMENTS_ENABLED'];
      setHost('beta.saoc.co.za');
      const seen = new Map<string, string>();
      for (const [label, fields] of statuses) {
        reseed();
        state.store.seed('vendorStandOrders', SUB, { issuedInTestMode: false, attemptId: 'live-attempt', ...fields });
        const before = JSON.stringify(order());
        seen.set(label, await snapshotOf(await initiate()));
        assert.equal(state.store.writes.length, 0, `${label}: nothing written`);
        assert.equal(JSON.stringify(order()), before, `${label}: order untouched`);
      }
      const distinct = new Set(seen.values());
      assert.equal(distinct.size, 1, `responses differ by status: ${JSON.stringify([...seen])}`);
      assert.equal(JSON.parse([...distinct][0]).status, 403);
    });

    test('the NOT-YOURS refusal is the same bytes as the malformed-stamp refusal', async () => {
      delete process.env['LIVE_PAYMENTS_ENABLED'];
      setHost('beta.saoc.co.za');
      state.store.seed('vendorStandOrders', SUB, { status: 'paid', issuedInTestMode: false, attemptId: 'a' });
      const foreign = await snapshotOf(await initiate());
      reseed();
      state.store.seed('vendorStandOrders', SUB, { status: 'pending', issuedInTestMode: 'false', attemptId: 'a', gatewayPending: null });
      const savedWarn = console.warn;
      console.warn = () => undefined;
      let malformed: string;
      try {
        malformed = await snapshotOf(await initiate());
      } finally {
        console.warn = savedWarn;
      }
      assert.equal(foreign, malformed);
    });

    test('a paid foreign order is never described as already paid', async () => {
      delete process.env['LIVE_PAYMENTS_ENABLED'];
      setHost('beta.saoc.co.za');
      state.store.seed('vendorStandOrders', SUB, { status: 'paid', issuedInTestMode: false, attemptId: 'a' });
      const response = await initiate();
      assert.notEqual(response.status, 409);
      assert.ok(!/paid/i.test(await response.text()));
    });

    test('race: absent at the first read, a live order appears before the transaction: refused with the same bytes, nothing written', async () => {
      delete process.env['LIVE_PAYMENTS_ENABLED'];
      setHost('beta.saoc.co.za');
      hooks.beforeTransaction = () => {
        state.store.seed('vendorStandOrders', SUB, { status: 'paid', issuedInTestMode: false, attemptId: 'live-attempt' });
      };
      const raced = await snapshotOf(await initiate());
      assert.equal(state.store.writes.length, 0, 'the beta transaction never wrote');
      assert.equal(order()?.['attemptId'], 'live-attempt');
      assert.equal(order()?.['issuedInTestMode'], false);
      hooks.beforeTransaction = null;
      reseed();
      state.store.seed('vendorStandOrders', SUB, { status: 'pending', issuedInTestMode: false, attemptId: 'x', gatewayPending: null });
      assert.equal(raced, await snapshotOf(await initiate()), 'same bytes as the pre-transaction refusal');
    });

    test('race: own beta order at the first read, replaced by a live order before the transaction: refused, live order intact', async () => {
      delete process.env['LIVE_PAYMENTS_ENABLED'];
      setHost('beta.saoc.co.za');
      state.store.seed('vendorStandOrders', SUB, { status: 'failed', issuedInTestMode: true, attemptId: 'beta-attempt' });
      hooks.beforeTransaction = () => {
        state.store.seed('vendorStandOrders', SUB, { status: 'paid', issuedInTestMode: false, attemptId: 'live-attempt' });
      };
      const response = await initiate();
      assert.equal(response.status, 403);
      assert.equal(state.store.writes.length, 0);
      assert.equal(order()?.['attemptId'], 'live-attempt');
    });
  });
});
