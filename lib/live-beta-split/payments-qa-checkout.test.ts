/**
 * Independent live/beta suite, checkout route rows: checks 5, 6, 7 (initiate side) and 8.
 *
 * The REAL app/api/tickets/checkout/route.ts runs over the real lib/deploy-env, lib/payments and
 * lib/orders. Replaced edges: Firestore (in-memory), Sanity (a recording fake), the secrets
 * environment (fake key values behind a name-recording proxy), next/headers. No network, no real
 * key. Run: tsx --tsconfig <worktree>/tsconfig.json --test <this file>.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import {
  FAKE_ENV,
  LIVE_NAMES,
  SANDBOX_NAMES,
  addStubs,
  installStubs,
  resetState,
  spyEnv,
  state,
  type SpyEnv,
} from './payments-qa-harness';

// ---- edges ---------------------------------------------------------------------------------

let routeEnv: SpyEnv = spyEnv();
const sanityCalls: string[] = [];
let ticketTypeDoc: Record<string, unknown> | null = null;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const queries = require('../../sanity/queries') as Record<string, string>;

function sanityFetch(query: string): Promise<unknown> {
  sanityCalls.push(query);
  if (query === queries['nationalShowSalesQuery']) return Promise.resolve({ salesOpen: true });
  if (query === queries['activeShowWindowQuery']) {
    return Promise.resolve([
      { _id: 'show-1', active: true, startDate: '2027-09-23', endDate: '2027-09-26' },
    ]);
  }
  if (query === queries['ticketTypeBySlugQuery']) return Promise.resolve(ticketTypeDoc);
  if (query === queries['ticketTypesByPoolQuery']) return Promise.resolve([]);
  return Promise.reject(new Error('unexpected sanity query in QA fake'));
}

addStubs({
  '@/sanity/lib/client': { client: { fetch: sanityFetch } },
  '@/lib/secrets': {
    getSecret: (name: string) => process.env[name],
    secretsEnv: () => routeEnv.env,
  },
  '../firebase-admin.ts': { initAdmin: () => ({}) },
});
installStubs();

const realFetch = globalThis.fetch;
const outbound: string[] = [];

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require('../../app/api/tickets/checkout/route') as typeof import('../../app/api/tickets/checkout/route');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const deployEnv = require('../deploy-env') as typeof import('../deploy-env');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const termsMod = require('../checkout-terms') as typeof import('../checkout-terms');

const savedFlag = process.env['LIVE_PAYMENTS_ENABLED'];
const savedRecovery = process.env['RECOVERY_TOKEN_SECRET'];
let requestCounter = 0;

function freshKey(): string {
  requestCounter += 1;
  return `00000000-0000-4000-8000-${String(requestCounter).padStart(12, '0')}`;
}

function setHosts(hosts: { host?: string; forwarded?: string }): void {
  state.headers = {};
  if (hosts.host !== undefined) state.headers['host'] = hosts.host;
  if (hosts.forwarded !== undefined) state.headers['x-forwarded-host'] = hosts.forwarded;
}

function post(attackerHost = 'attacker.example.com'): Promise<Response> {
  requestCounter += 1;
  const request = new NextRequest(`https://${attackerHost}/api/tickets/checkout`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: attackerHost,
      'x-forwarded-host': attackerHost,
      'x-forwarded-for': `10.1.${Math.floor(requestCounter / 250)}.${requestCounter % 250}`,
      'idempotency-key': freshKey(),
    },
    body: JSON.stringify({
      showId: 'nationalShow',
      termsAccepted: true,
      termsVersion: termsMod.CURRENT_TERMS_VERSIONS.termsVersion,
      refundPolicyVersion: termsMod.CURRENT_TERMS_VERSIONS.refundPolicyVersion,
      lineItems: [
        { ticketType: 'weekend-pass', attendeeName: 'Test Buyer', attendeeEmail: 'buyer@example.com' },
      ],
    }),
  });
  return route.POST(request);
}

function resetAll(): void {
  resetState();
  routeEnv = spyEnv();
  sanityCalls.length = 0;
  outbound.length = 0;
  ticketTypeDoc = {
    slug: 'weekend-pass',
    active: true,
    price: 100,
    capacity: 50,
    show: { _ref: 'show-1' },
  };
  process.env['RECOVERY_TOKEN_SECRET'] = 'fake-recovery-secret';
  state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'ozow' });
  globalThis.fetch = (async (input: unknown) => {
    outbound.push(String(input));
    throw new Error('QA harness: no network allowed');
  }) as typeof fetch;
}

function restoreAll(): void {
  globalThis.fetch = realFetch;
  if (savedFlag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
  else process.env['LIVE_PAYMENTS_ENABLED'] = savedFlag;
  if (savedRecovery === undefined) delete process.env['RECOVERY_TOKEN_SECRET'];
  else process.env['RECOVERY_TOKEN_SECRET'] = savedRecovery;
}

beforeEach(resetAll);
afterEach(restoreAll);

/** The refusal must have touched nothing: no CMS read, no Firestore read or write, no gateway call. */
function assertNothingTouched(): void {
  assert.deepEqual(sanityCalls, [], 'no Sanity read');
  assert.equal(state.store.reads, 0, 'no Firestore read');
  assert.equal(state.store.writes.length, 0, 'no Firestore write');
  assert.deepEqual(outbound, [], 'no gateway or other outbound call');
  const gatewayKeyReads = routeEnv.reads.filter((name) => /^(OZOW|PAYFAST)_/.test(name));
  assert.deepEqual(gatewayKeyReads, [], 'no gateway key name read');
}

const REFUSAL = 'Payment gateway is not configured. Please try again later.';

// ---- check 5 -------------------------------------------------------------------------------

describe('check 5: an unknown host creates no order and makes no gateway call', () => {
  const cases: Array<[string, { host?: string; forwarded?: string }]> = [
    ['a foreign host', { host: 'evil.example.com' }],
    ['a look-alike suffix', { host: 'saoc.co.za.evil.com' }],
    ['a look-alike prefix', { host: 'evil-saoc.co.za' }],
    ['no host header at all', {}],
    ['live Host with a beta X-Forwarded-Host (disagreement)', { host: 'saoc.co.za', forwarded: 'beta.saoc.co.za' }],
    ['beta Host with a live X-Forwarded-Host (disagreement)', { host: 'beta.saoc.co.za', forwarded: 'saoc.co.za' }],
    ['a comma-joined Host', { host: 'saoc.co.za,beta.saoc.co.za' }],
    ['a known Host plus a foreign forwarded entry', { host: 'beta.saoc.co.za', forwarded: 'beta.saoc.co.za,evil.example.com' }],
    ['a platform host alone (it abstains from the vote)', { host: 'svc-abc.a.run.app' }],
  ];
  for (const [label, hosts] of cases) {
    test(`${label} is refused before any read`, async () => {
      process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
      setHosts(hosts);
      const response = await post();
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: REFUSAL });
      assertNothingTouched();
    });
  }

  test('the attacker-controlled request URL and headers never decide the mode', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    setHosts({ host: 'evil.example.com' });
    const response = await post('saoc.co.za');
    assert.equal(response.status, 500, 'the request claims to be live, the server context says unknown');
    assertNothingTouched();
  });
});

// ---- check 6 -------------------------------------------------------------------------------

describe('check 6: only the exact string true opens live payments', () => {
  const refused: Array<[string, string | undefined]> = [
    ['unset', undefined],
    ['empty', ''],
    ['TRUE', 'TRUE'],
    ['True', 'True'],
    ['1', '1'],
    ['" true" (leading space)', ' true'],
    ['"true " (trailing space)', 'true '],
    ['yes', 'yes'],
    ['false', 'false'],
  ];
  for (const [label, value] of refused) {
    test(`a live host with the flag ${label} is refused before any read`, async () => {
      if (value === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
      else process.env['LIVE_PAYMENTS_ENABLED'] = value;
      setHosts({ host: 'saoc.co.za' });
      const response = await post();
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: REFUSAL });
      assertNothingTouched();
    });
  }

  test('the flag exactly true proceeds on a live host (the refusals above are not a dead route)', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    setHosts({ host: 'saoc.co.za' });
    const response = await post();
    assert.equal(response.status, 201);
    const orders = state.store.all('orders');
    assert.equal(orders.length, 1);
    assert.equal(orders[0].data['issuedInTestMode'], false, 'a live order carries the live stamp');
  });

  test('the flag never degrades a live host to sandbox: a refused live request stamps nothing', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    setHosts({ host: 'saoc.co.za' });
    await post();
    assert.equal(state.store.all('orders').length, 0);
    assert.equal(state.store.all('tickets').length, 0);
  });

  test('the flag does not affect beta: a beta host proceeds with the flag unset', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    setHosts({ host: 'beta.saoc.co.za' });
    const response = await post();
    assert.equal(response.status, 201);
    assert.equal(state.store.all('orders')[0].data['issuedInTestMode'], true);
  });
});

// ---- checks 7 (initiate side) and 8 --------------------------------------------------------

interface Handoff {
  fields: Record<string, string>;
  processUrl: string;
}

async function handoff(response: Response): Promise<Handoff> {
  assert.equal(response.status, 201, 'the success path must really be reached');
  return (await response.json()) as Handoff;
}

function hostnamesOfGatewayUrls(fields: Record<string, string>): string[] {
  const names = ['SuccessUrl', 'CancelUrl', 'ErrorUrl', 'NotifyUrl'];
  return names.map((name) => {
    const value = fields[name];
    assert.ok(typeof value === 'string' && value.length > 0, `${name} is present`);
    return new URL(value).hostname;
  });
}

describe('check 8: the four gateway URLs carry only the order environment hosts', () => {
  const liveHosts = new Set(['saoc.co.za', 'nos.saoc.co.za']);
  const betaHosts = new Set(['beta.saoc.co.za', 'beta-nos.saoc.co.za']);

  const liveVariants: Array<[string, { host?: string; forwarded?: string }, string]> = [
    ['apex Host', { host: 'saoc.co.za' }, 'saoc.co.za'],
    ['www Host', { host: 'www.saoc.co.za' }, 'www.saoc.co.za'],
    ['nos Host', { host: 'nos.saoc.co.za' }, 'nos.saoc.co.za'],
    ['platform Host with a live forwarded host', { host: 'svc-x.a.run.app', forwarded: 'saoc.co.za' }, 'attacker.example.com'],
    ['live Host with an agreeing www forwarded host', { host: 'saoc.co.za', forwarded: 'www.saoc.co.za' }, 'beta.saoc.co.za'],
  ];
  for (const [label, hosts, requestHost] of liveVariants) {
    test(`live order, ${label}: only live hosts`, async () => {
      process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
      setHosts(hosts);
      const result = await handoff(await post(requestHost));
      for (const hostname of hostnamesOfGatewayUrls(result.fields)) {
        assert.ok(liveHosts.has(hostname), `${hostname} is a live host`);
      }
      assert.equal(result.fields['NotifyUrl'].startsWith(`${deployEnv.originsFor('live').nos}/api/`), true);
    });
  }

  const betaVariants: Array<[string, { host?: string; forwarded?: string }, string]> = [
    ['beta saoc Host', { host: 'beta.saoc.co.za' }, 'saoc.co.za'],
    ['beta nos Host', { host: 'beta-nos.saoc.co.za' }, 'nos.saoc.co.za'],
    ['platform Host with a beta forwarded host', { host: 'svc-x.a.run.app', forwarded: 'beta.saoc.co.za' }, 'saoc.co.za'],
    ['beta Host while the request URL claims live', { host: 'beta.saoc.co.za' }, 'www.saoc.co.za'],
  ];
  for (const [label, hosts, requestHost] of betaVariants) {
    test(`beta order, ${label}: only beta hosts`, async () => {
      delete process.env['LIVE_PAYMENTS_ENABLED'];
      setHosts(hosts);
      const result = await handoff(await post(requestHost));
      for (const hostname of hostnamesOfGatewayUrls(result.fields)) {
        assert.ok(betaHosts.has(hostname), `${hostname} is a beta host`);
      }
    });
  }

  test('an attacker host in the request never appears in any gateway field', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    setHosts({ host: 'saoc.co.za' });
    const result = await handoff(await post('attacker.example.com'));
    assert.equal(JSON.stringify(result).includes('attacker.example.com'), false);
  });
});

describe('check 7 (initiate side): key names read per mode', () => {
  test('a beta checkout reads only sandbox key names', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    setHosts({ host: 'beta.saoc.co.za' });
    await handoff(await post());
    const names = new Set(routeEnv.reads);
    for (const name of LIVE_NAMES) assert.equal(names.has(name), false, `${name} must not be read on beta`);
    assert.ok(SANDBOX_NAMES.some((name) => names.has(name)), 'sandbox names were read');
  });

  test('a live checkout reads only live key names and no sandbox or PayFast name', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    setHosts({ host: 'saoc.co.za' });
    await handoff(await post());
    const names = [...new Set(routeEnv.reads)];
    for (const name of names) {
      assert.equal(/SANDBOX|PAYFAST/.test(name), false, `${name} must not be read on live`);
    }
    assert.ok(LIVE_NAMES.some((name) => names.includes(name)), 'live names were read');
  });

  test('the live order is signed with the live key, never the sandbox key', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    setHosts({ host: 'saoc.co.za' });
    const result = await handoff(await post());
    assert.equal(result.fields['SiteCode'], FAKE_ENV['OZOW_SITE_CODE']);
    assert.equal(result.fields['IsTest'], 'false');
  });

  test('the beta order is signed with the sandbox site and marked IsTest true', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    setHosts({ host: 'beta.saoc.co.za' });
    const result = await handoff(await post());
    assert.equal(result.fields['SiteCode'], FAKE_ENV['OZOW_SANDBOX_SITE_CODE']);
    assert.equal(result.fields['IsTest'], 'true');
  });

  test('a stored sandbox-amount override can never reach a live order', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    state.store.seed('adminSettings', 'ozowSandboxTestMode', { enabled: true });
    setHosts({ host: 'saoc.co.za' });
    const result = await handoff(await post());
    assert.equal(result.fields['Amount'], '100.00');
    assert.equal(state.store.all('orders')[0].data['expectedGatewayAmount'], null);
  });
});

describe('check 11d: no stored setting lets a live order use sandbox', () => {
  test('a stored payfast gateway, the sandbox amount override and a sandbox-flavoured settings doc leave a live order live', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'payfast', mode: 'sandbox' });
    state.store.seed('adminSettings', 'ozowSandboxTestMode', { enabled: true });
    state.store.seed('adminSettings', 'paymentMode', { mode: 'sandbox' });
    setHosts({ host: 'saoc.co.za' });
    const result = await handoff(await post());
    assert.equal(result.fields['IsTest'], 'false');
    assert.equal(result.fields['SiteCode'], FAKE_ENV['OZOW_SITE_CODE']);
    assert.equal(state.store.all('orders')[0].data['issuedInTestMode'], false);
    assert.equal(state.store.all('orders')[0].data['gateway'], 'ozow');
  });

  test('a missing stored gateway does not stop a live order, and does stop a beta one (fail closed in sandbox only)', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    state.store.collections.delete('adminSettings');
    setHosts({ host: 'saoc.co.za' });
    assert.equal((await post()).status, 201);
    setHosts({ host: 'beta.saoc.co.za' });
    assert.equal((await post()).status, 500);
  });
});
