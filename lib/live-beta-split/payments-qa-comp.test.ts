/**
 * Independent live/beta suite: the admin comp route stamps by the request payment mode.
 *
 * The REAL app/api/admin/tickets/comp/route.ts runs over the real lib/deploy-env and
 * lib/request-deploy-env. Replaced edges: the admin session and capability gate (always allowed),
 * the show-window lookup, and order creation (records the input it was given).
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import { addStubs, installStubs, resetState, state } from './payments-qa-harness';

const created: Array<Record<string, unknown>> = [];
let mailHangs = false;
let adminUid = 'admin-1';
let lateMail: { resolve: () => void } | null = null;
const timedOutWrites: Array<string> = [];
let keyCounter = 0;

const CATALOGUE: Record<string, Record<string, unknown>> = {};
const base = {
  active: true,
  demo: false,
  price: 100,
  capacity: 50,
  show: { _ref: 'nationalShow' },
  capacityPool: null,
  headcountPerUnit: 1,
};
CATALOGUE['adult'] = { ...base, slug: 'adult' };
CATALOGUE['day-visitor'] = { ...base, slug: 'day-visitor', requiresDaySelection: true };
const receipts: Array<Record<string, unknown>> = [];
let mailFails = false;

addStubs({
  '@/lib/admin-auth': {
    getAdminSession: async () => ({ ok: true, decodedToken: { uid: adminUid, email: 'admin@example.com' } }),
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
  '@/sanity/lib/client': {
    client: {
      fetch: async (query: string, params: Record<string, unknown> = {}) => {
        if (query.includes('_type == "show"')) return [{ _id: 'nationalShow', active: true }];
        if (query.includes('capacityPool == $pool')) return [];
        return CATALOGUE[String(params['slug'])] ?? null;
      },
    },
  },
  '@/lib/comp-receipt-record': {
    recordCompReceiptTimedOut: async (orderId: string) => {
      timedOutWrites.push(orderId);
    },
  },
  '@/lib/receipt-record': {
    ReceiptSendTimeoutError: class extends Error {},
    recordReceiptOutcome: async (input: Record<string, unknown>) => {
      receipts.push(input);
    },
  },
  // A relative specifier reaches the real module; the harness stubs only the '@/' one.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  '@/lib/ticket-order-fields': require('../ticket-order-fields'),
  '@/lib/confirmation-email': {
    deliverConfirmationEmailAfterCommit: async (send: () => Promise<void>, onError: (e: unknown) => void) => {
      try {
        await send();
      } catch (error) {
        onError(error);
      }
    },
    sendConfirmationEmail: async (input: Record<string, unknown>) => {
      if (mailHangs) {
        return new Promise<void>((resolve) => {
          lateMail = { resolve };
        });
      }
      if (mailFails) throw new Error('smtp down');
      state.mail.push({ kind: 'receipt', input });
    },
  },
  '@/lib/orders': {
    createOrderWithPosition: async (input: Record<string, unknown>) => {
      created.push(input);
      return { orderId: String(input['orderId']) };
    },
  },
  // The real key rules; only the Firestore lookup is replaced by the orders the stub wrote.
  '@/lib/comp-idempotency': {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ...require('../comp-idempotency'),
    findExistingComp: async (orderId: string) => {
      const order = created.find((entry) => entry['orderId'] === orderId);
      if (!order) return null;
      const outcome = receipts.find((entry) => entry['orderId'] === orderId);
      const stored = String(order['idempotencyKey']);
      return {
        orderId,
        fingerprint: stored.slice(stored.lastIndexOf(':') + 1),
        bookingRef: String(order['bookingRef']),
        emailSent: outcome?.['failed'] === false,
      };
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
        idempotencyKey: `test-submission-key-${(keyCounter += 1)}`,
        ...extra,
      }),
    }),
  );
}

beforeEach(() => {
  resetState();
  created.length = 0;
  receipts.length = 0;
  mailFails = false;
  mailHangs = false;
  adminUid = 'admin-1';
  lateMail = null;
  timedOutWrites.length = 0;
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

describe('Codex round 1: catalogue, bounds and receipt outcome', () => {
  test('an unknown ticket type is refused 400 and writes nothing', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    const response = await post('beta.saoc.co.za', { ticketType: 'invented-unlimited-pass' });
    assert.equal(response.status, 400);
    assert.equal(created.length, 0);
    assert.equal(state.mail.length, 0);
  });

  test('a 101-character name is refused 400; 100 is accepted', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    assert.equal((await post('beta.saoc.co.za', { attendeeName: 'x'.repeat(101) })).status, 400);
    assert.equal((await post('beta.saoc.co.za', { attendeeName: 'x'.repeat(100) })).status, 201);
  });

  test('a comp mail is flagged complimentary and carries no amount or status', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    await post('beta.saoc.co.za', { ticketType: 'day-visitor', chosenDay: '2027-09-25' });
    const input = (state.mail[0] as { input: Record<string, unknown> }).input;
    assert.equal(input['complimentary'], true);
    assert.equal(input['amountPaid'], undefined);
    assert.equal(input['paymentStatus'], undefined);
  });

  test('a failed comp mail is recorded on the order and the comp stays issued', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    mailFails = true;
    const response = await post('beta.saoc.co.za');
    const body = (await response.json()) as { emailSent: boolean };
    assert.equal(response.status, 201);
    assert.equal(body.emailSent, false);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.['failed'], true);
    assert.ok(receipts[0]?.['error'] instanceof Error);
  });

  test('a delivered comp records a successful receipt outcome on the order', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    await post('beta.saoc.co.za');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.['orderId'], created[0]?.['orderId']);
    assert.equal(receipts[0]?.['failed'], false);
  });
});

describe('Codex round 2: a hung mailer and a double submit', () => {
  test('a mailer that never settles still answers 201 emailSent:false and records the timeout', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    mailHangs = true;
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = post('beta.saoc.co.za');
      for (let turn = 0; turn < 100; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(8000);
      const response = await pending;
      const body = (await response.json()) as { emailSent: boolean };
      assert.equal(response.status, 201);
      assert.equal(body.emailSent, false);
    } finally {
      mock.timers.reset();
    }
    assert.equal(created.length, 1);
    assert.deepEqual(timedOutWrites, [created[0]?.['orderId']]);
    assert.equal(receipts.length, 0);
  });

  test('a send that delivers after the cap corrects the record from timed_out to sent', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    mailHangs = true;
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = post('beta.saoc.co.za');
      for (let turn = 0; turn < 100; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(8000);
      await pending;
    } finally {
      mock.timers.reset();
    }
    assert.equal(timedOutWrites.length, 1);
    (lateMail as { resolve: () => void } | null)?.resolve();
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.['failed'], false);
  });

  test('the same key twice issues one comp and one mail; the repeat returns the first comp', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    const extra = { idempotencyKey: 'one-submission-key-0001' };
    const first = (await (await post('beta.saoc.co.za', extra)).json()) as Record<string, unknown>;
    const secondResponse = await post('beta.saoc.co.za', extra);
    const second = (await secondResponse.json()) as Record<string, unknown>;
    assert.equal(secondResponse.status, 201);
    assert.equal(created.length, 1);
    assert.equal(state.mail.length, 1);
    assert.equal(second['bookingRef'], first['bookingRef']);
    assert.equal(second['orderId'], first['orderId']);
    assert.equal(second['emailSent'], true);
  });

  test('a different key is a new comp; a missing or malformed key is refused 400', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    assert.equal((await post('beta.saoc.co.za')).status, 201);
    assert.equal((await post('beta.saoc.co.za')).status, 201);
    assert.equal(created.length, 2);
    for (const idempotencyKey of [undefined, 'short', 'has spaces and is long enough ok', 7]) {
      assert.equal((await post('beta.saoc.co.za', { idempotencyKey })).status, 400);
    }
    assert.equal(created.length, 2);
  });
});

describe('Codex round 3: the key is bound to the request', () => {
  const KEY = { idempotencyKey: 'bound-key-for-one-request-1' };

  test('the same key for a different attendee is 409 and writes nothing', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    assert.equal((await post('beta.saoc.co.za', { ...KEY, attendeeName: 'Alice' })).status, 201);
    const second = await post('beta.saoc.co.za', { ...KEY, attendeeName: 'Bob', attendeeEmail: 'bob@example.com' });
    assert.equal(second.status, 409);
    assert.equal(created.length, 1);
    assert.equal(state.mail.length, 1);
  });

  test('the same key from a different admin is 409 and writes nothing', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    assert.equal((await post('beta.saoc.co.za', KEY)).status, 201);
    adminUid = 'admin-2';
    assert.equal((await post('beta.saoc.co.za', KEY)).status, 409);
    assert.equal(created.length, 1);
  });

  test('an exact repeat returns the first comp', async () => {
    delete process.env['LIVE_PAYMENTS_ENABLED'];
    const first = (await (await post('beta.saoc.co.za', KEY)).json()) as Record<string, unknown>;
    const again = await post('beta.saoc.co.za', KEY);
    assert.equal(again.status, 201);
    assert.equal(((await again.json()) as Record<string, unknown>)['bookingRef'], first['bookingRef']);
    assert.equal(created.length, 1);
  });
});
