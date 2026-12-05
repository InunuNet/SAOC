/**
 * Independent live/beta suite: the admin comp route stamps by the request payment mode.
 *
 * The REAL app/api/admin/tickets/comp/route.ts runs over the real lib/deploy-env and
 * lib/request-deploy-env. Replaced edges: the admin session and capability gate (always allowed),
 * the show-window lookup, and order creation (records the input it was given).
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { addStubs, installStubs, resetState, state } from './payments-qa-harness';

const created: Array<Record<string, unknown>> = [];

addStubs({
  '@/lib/admin-auth': {
    getAdminSession: async () => ({ ok: true, decodedToken: { uid: 'admin-1', email: 'admin@example.com' } }),
    hasCapability: () => true,
  },
  '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => null },
  '@/lib/orders': {
    createOrderWithPosition: async (input: Record<string, unknown>) => {
      created.push(input);
      return { orderId: 'order-1' };
    },
  },
});
installStubs();

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require('../../app/api/admin/tickets/comp/route') as typeof import('../../app/api/admin/tickets/comp/route');

const savedFlag = process.env['LIVE_PAYMENTS_ENABLED'];

function post(host: string): Promise<Response> {
  state.headers = { host };
  return route.POST(
    new Request(`https://${host}/api/admin/tickets/comp`, {
      method: 'POST',
      headers: { host, origin: `https://${host}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        showId: 'nationalShow',
        attendeeName: 'Pat',
        attendeeEmail: 'pat@example.com',
        ticketType: 'adult',
      }),
    }),
  );
}

beforeEach(() => {
  resetState();
  created.length = 0;
  console.error = () => undefined;
});

afterEach(() => {
  if (savedFlag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
  else process.env['LIVE_PAYMENTS_ENABLED'] = savedFlag;
});

const stampOf = (): unknown => JSON.stringify(created[0]).includes('"issuedInTestMode":true');

describe('comp issuance follows the payment mode of the request environment', () => {
  test('beta issues a test-stamped comp', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    const response = await post('beta.saoc.co.za');
    assert.equal(response.status, 201);
    assert.equal(created.length, 1);
    assert.equal(stampOf(), true);
  });

  test('live with the launch flag on issues a live-stamped comp', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    const response = await post('saoc.co.za');
    assert.equal(response.status, 201);
    assert.equal(created.length, 1);
    assert.equal(stampOf(), false);
  });

  for (const [label, flag, host] of [
    ['live with the flag unset', undefined, 'saoc.co.za'],
    ['live with the flag false', 'false', 'saoc.co.za'],
  ] as const) {
    test(`${label} refuses with the gateway body and writes nothing`, async () => {
      if (flag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
      else process.env['LIVE_PAYMENTS_ENABLED'] = flag;
      const response = await post(host);
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: 'Payment gateway is not configured. Please try again later.' });
      assert.equal(created.length, 0);
    });
  }

  test('an unknown host issues nothing (the cross-site guard refuses it first)', async () => {
    process.env['LIVE_PAYMENTS_ENABLED'] = 'true';
    const response = await post('evil.example.com');
    assert.equal(response.status, 403);
    assert.equal(created.length, 0);
  });
});
