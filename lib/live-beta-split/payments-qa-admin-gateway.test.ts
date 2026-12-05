/**
 * Independent live/beta suite, check 11: the admin gateway setting route.
 *
 * The REAL app/api/admin/settings/active-payment-gateway/route.ts runs over the real lib/deploy-env,
 * lib/payment-settings-audit and lib/payments/active-gateway. Replaced edges: Firestore (in-memory),
 * the admin session and capability gate (always allowed: the gate is not what is under test, and
 * a wrongly denied gate would hide the mode and host rules), and the show-window lookup.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import { addStubs, installStubs, resetState, state } from './payments-qa-harness';

addStubs({
  '@/lib/admin-auth': {
    getAdminSession: async () => ({
      ok: true,
      decodedToken: { uid: 'admin-1', email: 'admin@example.com' },
    }),
    hasCapability: () => true,
  },
  '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => null },
});
installStubs();

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require('../../app/api/admin/settings/active-payment-gateway/route') as typeof import('../../app/api/admin/settings/active-payment-gateway/route');

const savedFlag = process.env['LIVE_PAYMENTS_ENABLED'];

function put(body: unknown): Promise<Response> {
  return route.PUT(
    new NextRequest('http://localhost/api/admin/settings/active-payment-gateway', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

function storedGateway(): unknown {
  return state.store.get('adminSettings', 'activePaymentGateway')?.['gateway'];
}

function nothingWritten(): void {
  assert.equal(state.store.writes.length, 0, 'no setting or audit write');
  assert.equal(state.store.all('adminSettingsAudit').length, 0, 'no audit entry');
}

beforeEach(() => {
  resetState();
  state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'ozow' });
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
  else process.env['LIVE_PAYMENTS_ENABLED'] = savedFlag;
});

describe('check 11a: a body carrying `mode` is refused with 400 on every host', () => {
  const hosts: Array<[string, string | undefined, { host?: string; forwarded?: string }]> = [
    ['beta', undefined, { host: 'beta.saoc.co.za' }],
    ['live with the flag on', 'true', { host: 'saoc.co.za' }],
    ['live with the flag off', undefined, { host: 'saoc.co.za' }],
    ['an unknown host', 'true', { host: 'evil.example.com' }],
  ];
  const bodies: Array<[string, unknown]> = [
    ['mode live with a gateway', { mode: 'live', gateway: 'ozow' }],
    ['mode sandbox with a gateway', { mode: 'sandbox', gateway: 'ozow' }],
    ['mode alone', { mode: 'live' }],
    ['mode null', { mode: null, gateway: 'ozow' }],
    ['mode undefined-shaped empty string', { mode: '', gateway: 'ozow' }],
  ];
  for (const [hostLabel, flag, hosts_] of hosts) {
    for (const [bodyLabel, body] of bodies) {
      test(`${hostLabel}: ${bodyLabel}`, async () => {
        if (flag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
        else process.env['LIVE_PAYMENTS_ENABLED'] = flag;
        state.headers = {};
        if (hosts_.host) state.headers['host'] = hosts_.host;
        if (hosts_.forwarded) state.headers['x-forwarded-host'] = hosts_.forwarded;
        const response = await put(body);
        assert.equal(response.status, 400);
        nothingWritten();
        assert.equal(storedGateway(), 'ozow');
      });
    }
  }
});

describe('check 11b: a PUT from a live or unknown host is refused with 403', () => {
  const refusedHosts: Array<[string, string | undefined, { host?: string; forwarded?: string }]> = [
    ['live host, flag on', 'true', { host: 'saoc.co.za' }],
    ['live host, flag off', undefined, { host: 'saoc.co.za' }],
    ['live www host', 'true', { host: 'www.saoc.co.za' }],
    ['live nos host', 'true', { host: 'nos.saoc.co.za' }],
    ['no host header', 'true', {}],
    ['foreign host', 'true', { host: 'evil.example.com' }],
    ['live host with a beta forwarded host (disagreement)', 'true', { host: 'saoc.co.za', forwarded: 'beta.saoc.co.za' }],
    ['beta host with a live forwarded host (disagreement)', 'true', { host: 'beta.saoc.co.za', forwarded: 'saoc.co.za' }],
  ];
  for (const [label, flag, hosts] of refusedHosts) {
    test(label, async () => {
      if (flag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
      else process.env['LIVE_PAYMENTS_ENABLED'] = flag;
      state.headers = {};
      if (hosts.host) state.headers['host'] = hosts.host;
      if (hosts.forwarded) state.headers['x-forwarded-host'] = hosts.forwarded;
      const response = await put({ gateway: 'payfast' });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: 'Forbidden' });
      nothingWritten();
      assert.equal(storedGateway(), 'ozow', 'the stored gateway is unchanged');
    });
  }

  test('a beta host may change the setting (the refusals above are not a dead route)', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    state.headers = { host: 'beta.saoc.co.za' };
    const response = await put({ gateway: 'payfast' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { gateway: 'payfast', mode: 'sandbox', changed: true });
    assert.equal(storedGateway(), 'payfast');
    assert.equal(state.store.all('adminSettingsAudit').length, 1);
  });

  test('a beta nos host may change the setting', async () => {
    state.headers = { host: 'beta-nos.saoc.co.za' };
    const response = await put({ gateway: 'payfast' });
    assert.equal(response.status, 200);
  });
});

describe('check 11c: no setting can name a mode', () => {
  test('a beta PUT with an invalid gateway is 400 and writes nothing', async () => {
    state.headers = { host: 'beta.saoc.co.za' };
    for (const body of [{ gateway: 'live' }, { gateway: 'sandbox' }, { gateway: '' }, {}, [], 'x']) {
      const response = await put(body);
      assert.equal(response.status, 400);
    }
    nothingWritten();
  });

  test('a malformed JSON body is 400', async () => {
    state.headers = { host: 'beta.saoc.co.za' };
    assert.equal((await put('{not json')).status, 400);
    nothingWritten();
  });

  test('the audit entry of a beta change records sandbox, never live', async () => {
    state.headers = { host: 'beta.saoc.co.za' };
    await put({ gateway: 'payfast' });
    const [entry] = state.store.all('adminSettingsAudit');
    assert.equal(entry.data['mode'], 'sandbox');
  });

  test('GET reports the request environment mode and live always shows ozow', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'payfast' });
    state.headers = { host: 'saoc.co.za' };
    const live = await (await route.GET()).json();
    assert.deepEqual(live, { gateway: 'ozow', mode: 'live' });
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    state.headers = { host: 'beta.saoc.co.za' };
    const beta = await (await route.GET()).json();
    assert.deepEqual(beta, { gateway: 'payfast', mode: 'sandbox' });
  });
});

describe('check 11d: exactly one key, and the stored choice is read in sandbox only', () => {
  test('a beta PUT carrying any extra key is 400 and writes nothing', async () => {
    state.headers = { host: 'beta.saoc.co.za' };
    for (const body of [
      { gateway: 'payfast', extra: 1 },
      { gateway: 'payfast', mode: 'live' },
      { gateway: 'payfast', isTest: true },
    ]) {
      assert.equal((await put(body)).status, 400, JSON.stringify(body));
    }
    nothingWritten();
    assert.equal(storedGateway(), 'ozow');
  });

  const nonSandbox: Array<[string, string | undefined, string]> = [
    ['live with the flag off (payments off)', undefined, 'saoc.co.za'],
    ['live with the flag on', 'true', 'saoc.co.za'],
    ['an unknown host', 'true', 'evil.example.com'],
  ];
  for (const [label, flag, host] of nonSandbox) {
    test(`GET on ${label} reports ozow even with payfast stored`, async () => {
      if (flag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
      else process.env['LIVE_PAYMENTS_ENABLED'] = flag;
      state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'payfast' });
      state.headers = { host };
      const body = (await (await route.GET()).json()) as { gateway: string; mode: string };
      assert.equal(body.gateway, 'ozow');
      assert.notEqual(body.mode, 'sandbox');
    });
  }
});
