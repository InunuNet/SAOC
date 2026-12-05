/**
 * live-beta-split F4 -- payments per environment (goldens/route-behaviour.md rows PR1-PR29).
 *
 * Offline: fake keys only, no network, no Firestore, no Ozow call. Every provider is built with an
 * injected environment wrapped in a spy that records each key NAME read, so a row can assert that
 * no name of the other mode was ever touched. Rows that need a whole route (PR2-PR8 route level,
 * PR17-PR22, PR27) are exercised here at the unit that decides them; the route-level wiring is
 * listed as a gap in the F4 result file.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import test from 'node:test';

import { Timestamp } from 'firebase-admin/firestore';

import {
  envOfPaymentRecord,
  hostContext,
  issuedInTestModeFor,
  orderModeMatches,
  originsFor,
  ozowIsTestField,
  ozowKeyNames,
  paymentModeFor,
  paymentRecordHoldsSeatIn,
  payfastKeyNames,
  sandboxAmountOverrideAllowed,
  type GatewayMode,
} from '../deploy-env';
import { generateOzowHash, OZOW_NOTIFY_FIELD_ORDER } from '../ozow';
import { buildModeMismatchRecord } from '../payment-mode-mismatch';
import { resolveGatewayForMode } from '../payments/active-gateway';
import {
  peekNotificationReference,
  resolveProvider,
  verifyNotificationForOrder,
} from '../payments';
import { qaFixturesAllowed } from '../ticket-on-sale';

const FAKE_LIVE_PRIVATE_KEY = 'fake-live-private-key';
const FAKE_SANDBOX_PRIVATE_KEY = 'fake-sandbox-private-key';
const FAKE_ENV: Record<string, string> = {
  OZOW_SITE_CODE: 'LIVE-SITE',
  OZOW_PRIVATE_KEY: FAKE_LIVE_PRIVATE_KEY,
  OZOW_API_KEY: 'live-api',
  OZOW_SANDBOX_SITE_CODE: 'TEST-SITE',
  OZOW_SANDBOX_PRIVATE_KEY: FAKE_SANDBOX_PRIVATE_KEY,
  OZOW_SANDBOX_API_KEY: 'sandbox-api',
};
const SANDBOX_NAMES = ['OZOW_SANDBOX_SITE_CODE', 'OZOW_SANDBOX_PRIVATE_KEY', 'OZOW_SANDBOX_API_KEY'];
const LIVE_NAMES = ['OZOW_SITE_CODE', 'OZOW_PRIVATE_KEY', 'OZOW_API_KEY'];
const REFERENCE = 'REF-ORDER-0001';
const PLATFORM_HOST = 'saoc-prod--saoc-webapp.europe-west4.hosted.app';

interface SpyEnv {
  env: Record<string, string | undefined>;
  reads: string[];
}

/** An environment that records every key name read from it. */
function spyEnv(): SpyEnv {
  const reads: string[] = [];
  const env = new Proxy({ ...FAKE_ENV } as Record<string, string | undefined>, {
    get(target, property) {
      if (typeof property === 'string') reads.push(property);
      return target[property as string];
    },
  });
  return { env, reads };
}

/** A signed Ozow notice body. `signedWith` picks which fake private key signs it. */
function ozowNotice(options: {
  signedWith: string;
  isTest: 'true' | 'false';
  reference?: string;
  tamperHash?: boolean;
}): string {
  const fields: Record<string, string> = {
    SiteCode: 'ANY-SITE',
    TransactionId: 'gateway-tx-1',
    TransactionReference: options.reference ?? REFERENCE,
    Amount: '10.00',
    Status: 'Complete',
    Optional1: '',
    Optional2: '',
    Optional3: '',
    Optional4: '',
    Optional5: '',
    CurrencyCode: 'ZAR',
    IsTest: options.isTest,
    StatusMessage: '',
  };
  const hash = generateOzowHash(fields, OZOW_NOTIFY_FIELD_ORDER, options.signedWith);
  const params = new URLSearchParams(fields);
  params.set('Hash', options.tamperHash ? `${hash.slice(0, -1)}0` : hash);
  return params.toString();
}

function request(rawBody: string) {
  return { rawBody, headers: new Headers() };
}

// ---- PR1, PR3: key names, IsTest, and the stamp per mode -----------------------------------

test('PR1/PR3: key names and IsTest are fixed by the mode', () => {
  assert.deepEqual(Object.values(ozowKeyNames('sandbox')).sort(), [...SANDBOX_NAMES].sort());
  assert.deepEqual(Object.values(ozowKeyNames('live')).sort(), [...LIVE_NAMES].sort());
  assert.equal(ozowIsTestField('sandbox'), 'true');
  assert.equal(ozowIsTestField('live'), 'false');
  assert.equal(issuedInTestModeFor('sandbox'), true);
  assert.equal(issuedInTestModeFor('live'), false);
});

for (const [mode, own, other, isTest] of [
  ['sandbox', SANDBOX_NAMES, LIVE_NAMES, 'true'],
  ['live', LIVE_NAMES, SANDBOX_NAMES, 'false'],
] as const) {
  test(`PR1/PR3: ${mode} initiate reads only its own names and signs IsTest ${isTest}`, async () => {
    const spy = spyEnv();
    const provider = resolveProvider('ozow', mode, { env: spy.env });
    assert.ok(provider);
    assert.deepEqual(provider.readiness('initiate'), { ready: true });
    const result = await provider.initiate({
      reference: REFERENCE,
      amountFormatted: '10.00',
      itemName: 'Ticket',
      returnUrl: 'https://example.test/ok',
      cancelUrl: 'https://example.test/cancel',
      notifyUrl: 'https://example.test/notify',
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.fields.IsTest, isTest);
    for (const name of other) assert.ok(!spy.reads.includes(name), `${mode} read ${name}`);
    for (const name of own) assert.ok(spy.reads.includes(name), `${mode} never read ${name}`);
  });
}

// ---- PR2, PR4: mode off -------------------------------------------------------------------

test('PR2/PR4: live without the flag, and any unknown host, is off', () => {
  assert.equal(paymentModeFor('live', undefined), 'off');
  assert.equal(paymentModeFor('live', 'true'), 'live');
  assert.equal(paymentModeFor('beta', 'true'), 'sandbox');
  const platformOnly = hostContext({ host: PLATFORM_HOST, forwardedHost: null, hostedRuntime: true });
  assert.equal(paymentModeFor(platformOnly.env, 'true'), 'off');
  const disagree = hostContext({
    host: 'beta.saoc.co.za',
    forwardedHost: 'saoc.co.za',
    hostedRuntime: true,
  });
  assert.equal(paymentModeFor(disagree.env, 'true'), 'off');
});

// ---- PR3, PR5: the R0.01 override -----------------------------------------------------------

test('PR3/PR5: the R0.01 override is sandbox only', () => {
  assert.equal(sandboxAmountOverrideAllowed('sandbox'), true);
  assert.equal(sandboxAmountOverrideAllowed('live'), false);
});

// ---- PR9-PR15: notify verification keyed by the order ---------------------------------------

test('PR9: live-key hash, IsTest false, live order settles whatever the host', async () => {
  const spy = spyEnv();
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_LIVE_PRIVATE_KEY, isTest: 'false' })),
    false,
    { env: spy.env }
  );
  assert.equal(verdict.verified, true);
  if (verdict.verified) assert.equal(verdict.mode, 'live');
});

test('PR10: sandbox-key hash, IsTest true, test order verifies as sandbox', async () => {
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_SANDBOX_PRIVATE_KEY, isTest: 'true' })),
    true,
    { env: spyEnv().env }
  );
  assert.equal(verdict.verified, true);
  if (verdict.verified) assert.equal(verdict.mode, 'sandbox');
});

test('PR10: an order with the field missing is a legacy test order', async () => {
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_SANDBOX_PRIVATE_KEY, isTest: 'true' })),
    undefined,
    { env: spyEnv().env }
  );
  assert.equal(verdict.verified, true);
});

test('PR11: sandbox-key hash against a live order is refused (no fallback to the other key)', async () => {
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_SANDBOX_PRIVATE_KEY, isTest: 'true' })),
    false,
    { env: spyEnv().env }
  );
  assert.equal(verdict.verified, false);
  if (!verdict.verified) assert.equal(verdict.reason, 'signature-mismatch');
});

test('PR12: live-key hash against a test order is refused', async () => {
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_LIVE_PRIVATE_KEY, isTest: 'false' })),
    true,
    { env: spyEnv().env }
  );
  assert.equal(verdict.verified, false);
});

test('PR13: live-key valid but IsTest true is refused as a mode mismatch', async () => {
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_LIVE_PRIVATE_KEY, isTest: 'true' })),
    false,
    { env: spyEnv().env }
  );
  assert.equal(verdict.verified, false);
  if (!verdict.verified) {
    assert.equal(verdict.reason, 'mode-mismatch');
    assert.equal(verdict.mode, 'live');
  }
});

test('PR14: sandbox-key valid but IsTest false is refused as a mode mismatch', async () => {
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_SANDBOX_PRIVATE_KEY, isTest: 'false' })),
    true,
    { env: spyEnv().env }
  );
  assert.equal(verdict.verified, false);
  if (!verdict.verified) assert.equal(verdict.reason, 'mode-mismatch');
});

test('PR15: the stand-order reference is read from the same claimed field', () => {
  const body = ozowNotice({
    signedWith: FAKE_LIVE_PRIVATE_KEY,
    isTest: 'false',
    reference: 'VSO-sub123::attempt9',
  });
  assert.equal(peekNotificationReference('ozow', body), 'VSO-sub123::attempt9');
  assert.equal(peekNotificationReference('payfast', 'm_payment_id=VSO-a%3A%3Ab'), 'VSO-a::b');
  assert.equal(peekNotificationReference('nobody', body), null);
  assert.equal(peekNotificationReference('ozow', 'Amount=1'), null);
});

// ---- PR16: PayFast is sandbox only ---------------------------------------------------------

test('PR16: PayFast has no live keys and is refused for a live order', async () => {
  assert.equal(payfastKeyNames('live'), null);
  assert.ok(payfastKeyNames('sandbox'));
  const live = resolveProvider('payfast', 'live', { env: {} });
  assert.ok(live);
  assert.equal(live.readiness('initiate').ready, false);
  const verdict = await verifyNotificationForOrder(
    'payfast',
    request('m_payment_id=REF&signature=abc'),
    false,
    { env: {} }
  );
  assert.equal(verdict.verified, false);
  if (!verdict.verified) assert.equal(verdict.reason, 'not-configured');
});

// ---- PR17, PR18: stamps and the door ------------------------------------------------------

test('PR17: the stamp follows the request environment, and unknown has no mode', () => {
  assert.equal(issuedInTestModeFor(paymentModeFor('beta', undefined) === 'sandbox' ? 'sandbox' : 'live'), true);
  assert.equal(issuedInTestModeFor(paymentModeFor('live', 'true') === 'live' ? 'live' : 'sandbox'), false);
  assert.equal(paymentModeFor('unknown', 'true'), 'off');
});

// ---- PR19, PR29: seats are counted per environment ----------------------------------------

function seatsHeld(env: 'live' | 'beta', stamps: readonly unknown[]): number {
  return stamps.filter((stamp) => paymentRecordHoldsSeatIn(env, stamp)).length;
}

test('PR19: live and beta counts do not see each other', () => {
  const stamps = [false, false, false, true, true, true, true, true];
  assert.equal(seatsHeld('live', stamps), 3);
  assert.equal(seatsHeld('beta', stamps), 5);
});

test('PR29: a malformed stamp holds its seat in both environments', () => {
  const stamps = [false, false, true, true, true, null];
  assert.equal(seatsHeld('live', stamps), 3);
  assert.equal(seatsHeld('beta', stamps), 4);
  assert.equal(paymentRecordHoldsSeatIn('unknown', true), true);
});

// ---- PR23: QA fixtures --------------------------------------------------------------------

test('PR23: QA fixtures are allowed only outside production and only off live', () => {
  assert.equal(qaFixturesAllowed({ NODE_ENV: 'development' }, false), true);
  assert.equal(qaFixturesAllowed({ NODE_ENV: 'development' }, true), false);
  assert.equal(qaFixturesAllowed({ NODE_ENV: 'production' }, false), false);
});

// ---- PR24, PR25: the order fixes which keys are read --------------------------------------

test('PR24: a live order reads only live key names, a test order only sandbox names', async () => {
  const live = spyEnv();
  await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_LIVE_PRIVATE_KEY, isTest: 'false' })),
    false,
    { env: live.env }
  );
  for (const name of SANDBOX_NAMES) assert.ok(!live.reads.includes(name), `live order read ${name}`);
  assert.ok(live.reads.includes('OZOW_PRIVATE_KEY'));

  const test_ = spyEnv();
  await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_SANDBOX_PRIVATE_KEY, isTest: 'true' })),
    true,
    { env: test_.env }
  );
  for (const name of LIVE_NAMES) assert.ok(!test_.reads.includes(name), `test order read ${name}`);
});

test('PR24: a hash made with the wrong mode key never verifies, however it is sent', async () => {
  const spy = spyEnv();
  const verdict = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_LIVE_PRIVATE_KEY, isTest: 'false' })),
    true,
    { env: spy.env }
  );
  assert.equal(verdict.verified, false);
  for (const name of LIVE_NAMES) assert.ok(!spy.reads.includes(name), `read ${name}`);
});

for (const stamp of [null, 'false', 'true', 0, 'live']) {
  test(`PR25: an order stamp of ${JSON.stringify(stamp)} is refused before any key is read`, async () => {
    const spy = spyEnv();
    const verdict = await verifyNotificationForOrder(
      'ozow',
      request(ozowNotice({ signedWith: FAKE_LIVE_PRIVATE_KEY, isTest: 'false' })),
      stamp,
      { env: spy.env }
    );
    assert.equal(verdict.verified, false);
    if (!verdict.verified) assert.equal(verdict.reason, 'unknown-order-mode');
    assert.deepEqual(spy.reads, []);
  });
}

// ---- PR26: the mismatch record ------------------------------------------------------------

test('PR26: a valid signature with a disagreeing IsTest is a mismatch; a bad hash is not', async () => {
  const mismatch = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_SANDBOX_PRIVATE_KEY, isTest: 'false' })),
    true,
    { env: spyEnv().env }
  );
  assert.equal(mismatch.verified, false);
  if (!mismatch.verified) {
    assert.equal(mismatch.reason, 'mode-mismatch');
    assert.equal(mismatch.mode, 'sandbox');
  }

  const forged = await verifyNotificationForOrder(
    'ozow',
    request(ozowNotice({ signedWith: FAKE_SANDBOX_PRIVATE_KEY, isTest: 'false', tamperHash: true })),
    true,
    { env: spyEnv().env }
  );
  assert.equal(forged.verified, false);
  if (!forged.verified) assert.notEqual(forged.reason, 'mode-mismatch');
});

test('PR26: the stored record is exactly { at, mode, provider, isTest } with no undefined', () => {
  const now = Timestamp.now();
  const record = buildModeMismatchRecord({
    collection: 'orders',
    docId: 'order-1',
    mode: 'sandbox',
    provider: 'ozow',
    rawIsTest: 'false',
    now,
  });
  assert.deepEqual(record, { at: now, mode: 'sandbox', provider: 'ozow', isTest: 'false' });
  const long = buildModeMismatchRecord({
    collection: 'orders',
    docId: 'order-1',
    mode: 'live',
    provider: 'ozow',
    rawIsTest: 'x'.repeat(100),
    now,
  });
  assert.equal(long.isTest.length, 8);
  const absent = buildModeMismatchRecord({
    collection: 'orders',
    docId: 'order-1',
    mode: 'live',
    provider: 'ozow',
    rawIsTest: null,
    now,
  });
  assert.equal(absent.isTest, '');
  assert.ok(Object.values(absent).every((value) => value !== undefined));
});

// ---- PR27, PR28: the stored gateway is a sandbox setting ------------------------------------

test('PR28: live mode uses Ozow and never reads the stored gateway', async () => {
  const exploding = {
    collection() {
      throw new Error('the stored gateway must not be read in live mode');
    },
  };
  assert.equal(await resolveGatewayForMode('live', { db: exploding }), 'ozow');
});

test('PR28: sandbox mode still uses the stored gateway', async () => {
  const stored = {
    collection: () => ({
      doc: () => ({ get: async () => ({ exists: true, data: () => ({ gateway: 'payfast' }) }) }),
    }),
  };
  // The structural stub is narrower than Firestore's own type; the resolver only calls this chain.
  const db = stored as unknown as Parameters<typeof resolveGatewayForMode>[1] extends infer D
    ? D extends { db?: infer T }
      ? T
      : never
    : never;
  assert.equal(await resolveGatewayForMode('sandbox', { db }), 'payfast');
});

// ---- stamps: the helper table the rows rely on --------------------------------------------

test('stamp helpers: false is live, true or missing is beta, anything else matches nothing', () => {
  assert.equal(envOfPaymentRecord(false), 'live');
  assert.equal(envOfPaymentRecord(true), 'beta');
  assert.equal(envOfPaymentRecord(undefined), 'beta');
  assert.equal(envOfPaymentRecord(null), 'unknown');
  for (const mode of ['live', 'sandbox'] as const satisfies readonly GatewayMode[]) {
    assert.equal(orderModeMatches(null, mode), false);
  }
});

// ---- Origins: gateway URLs and mail/PDF links come from the order's environment -------------

const REQUEST_PATH_FILES = [
  '../../app/api/tickets/checkout/route.ts',
  '../../app/api/vendors/stand-payment/initiate/route.ts',
  '../../app/api/tickets/pdf/route.ts',
  '../confirmation-email.ts',
  '../vendor-payment-confirmation.ts',
  '../ticket-pdf-data.ts',
];

for (const relative of REQUEST_PATH_FILES) {
  test(`origins: ${relative} takes no build-time origin`, () => {
    const source = readFileSync(resolvePath(__dirname, relative), 'utf8');
    assert.doesNotMatch(source, /\bnosUrl\(|\bnosOrigin\(|\bsaocOrigin\(|\bsaocUrl\(/);
  });
}

test('origins: a live order gets live hosts and a beta order beta hosts', () => {
  const live = originsFor('live');
  const beta = originsFor('beta');
  assert.notEqual(live.nos, beta.nos);
  assert.notEqual(live.saoc, beta.saoc);
});
