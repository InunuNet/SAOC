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
  '@/lib/checkin-context': {
    getCheckinContext: async () => ({
      window: { startDate: new Date('2027-09-23T00:00:00+02:00'), endDate: new Date('2027-09-26T23:59:59+02:00') },
      daySelectionTypes: ['day-visitor'],
      excludedDaysByType: { 'day-visitor': ['2027-09-23'] },
    }),
  },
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

function post(host: string, extra: Record<string, unknown> = {}): Promise<Response> {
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
        ...extra,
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

describe('T-BUG 9: a comp is delivered and carries the day the door needs', () => {
  test('a comp mails the attendee once and reports it', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    const response = await post('beta.saoc.co.za');
    const body = (await response.json()) as { emailSent: boolean; bookingRef: string };
    assert.equal(response.status, 201);
    assert.equal(body.emailSent, true);
    assert.equal(state.mail.length, 1);
    assert.equal(created[0]?.['chosenDay'], null);
    assert.equal(created[0]?.['amount'], 0);
  });

  test('a Day Pass comp without a day, or on an excluded day, is refused and writes nothing', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    for (const extra of [{ ticketType: 'day-visitor' }, { ticketType: 'day-visitor', chosenDay: '2027-09-23' }]) {
      const response = await post('beta.saoc.co.za', extra);
      assert.equal(response.status, 400);
    }
    assert.equal(created.length, 0);
    assert.equal(state.mail.length, 0);
  });

  test('a Day Pass comp on a valid day stores the day and mails it', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    const response = await post('beta.saoc.co.za', { ticketType: 'day-visitor', chosenDay: '2027-09-25' });
    assert.equal(response.status, 201);
    assert.equal(created[0]?.['chosenDay'], '2027-09-25');
    assert.equal(state.mail.length, 1);
  });
});
