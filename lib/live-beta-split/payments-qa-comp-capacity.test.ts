/**
 * Codex round 1, defect 1: a comp holds a seat, so it must pass the same capacity check a purchase
 * does, atomically in the write transaction. The REAL comp route, comp-stock and lib/orders run over
 * the in-memory store; only the admin gate, the show window and the Sanity catalogue are replaced.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { addStubs, installStubs, resetState, state } from './payments-qa-harness';

const SHOW = 'nationalShow';
const CATALOGUE: Record<string, Record<string, unknown>> = {};
const base = { active: true, demo: false, price: 100, show: { _ref: SHOW }, headcountPerUnit: 1 };

addStubs({
  // A relative specifier reaches the real module; the harness stubs only the '@/' one.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  '@/lib/ticket-order-fields': require('../ticket-order-fields'),
  // lib/data/tickets.ts imports the initialiser by a relative specifier the harness does not cover.
  '../firebase-admin.ts': { initAdmin: () => ({}) },
  '@/lib/admin-auth': {
    getAdminSession: async () => ({ ok: true, decodedToken: { uid: 'a', email: 'admin@example.com' } }),
    hasCapability: () => true,
  },
  '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => null },
  '@/lib/checkin-context': {
    getCheckinContext: async () => ({
      window: { startDate: new Date('2027-09-23T00:00:00+02:00'), endDate: new Date('2027-09-26T23:59:59+02:00') },
      daySelectionTypes: ['day-visitor'],
      excludedDaysByType: {},
    }),
  },
  '@/sanity/lib/client': {
    client: {
      fetch: async (query: string, params: Record<string, unknown> = {}) => {
        if (query.includes('_type == "show"')) return [{ _id: SHOW, active: true }];
        if (query.includes('capacityPool == $pool')) return [];
        return CATALOGUE[String(params['slug'])] ?? null;
      },
    },
  },
});
installStubs();

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require('../../app/api/admin/tickets/comp/route') as typeof import('../../app/api/admin/tickets/comp/route');

let keyCounter = 0;

function seedSeat(id: string, ticketType: string, chosenDay: string | null = null): void {
  state.store.seed('tickets', id, {
    showId: SHOW,
    ticketType,
    chosenDay,
    status: 'paid',
    issuedInTestMode: true,
  });
}

function post(extra: Record<string, unknown>): Promise<Response> {
  const host = 'beta.saoc.co.za';
  state.headers = { host };
  return route.POST(
    new Request(`https://${host}/api/admin/tickets/comp`, {
      method: 'POST',
      headers: { host, origin: `https://${host}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        showId: SHOW,
        attendeeName: 'Pat',
        attendeeEmail: 'pat@example.com',
        ticketType: 'adult',
        idempotencyKey: `capacity-submission-${(keyCounter += 1)}`,
        ...extra,
      }),
    }),
  );
}

beforeEach(() => {
  resetState();
  delete process.env['LIVE_PAYMENTS_ENABLED'];
  console.error = () => undefined;
  CATALOGUE['adult'] = { ...base, slug: 'adult', capacity: 1 };
  CATALOGUE['day-visitor'] = { ...base, slug: 'day-visitor', capacity: 1, requiresDaySelection: true };
});

describe('a comp obeys capacity', () => {
  test('capacity 1 with 1 paid seat: the comp is refused 409 and writes nothing', async () => {
    seedSeat('t1', 'adult');
    const response = await post({});
    assert.equal(response.status, 409);
    assert.equal(state.store.all('orders').length, 0);
    assert.equal(state.store.all('tickets').length, 1);
    assert.equal(state.mail.length, 0);
  });

  test('capacity 1 with no seat taken: the comp is issued and holds the seat', async () => {
    assert.equal((await post({})).status, 201);
    assert.equal(state.store.all('tickets').length, 1);
    assert.equal((await post({})).status, 409);
  });

  test('an inactive ticket type is refused 400 and writes nothing', async () => {
    CATALOGUE['adult'] = { ...CATALOGUE['adult'], active: false };
    assert.equal((await post({})).status, 400);
    assert.equal(state.store.all('orders').length, 0);
    assert.equal(state.mail.length, 0);
  });

  test('a Day Pass day at its per-day cap refuses; another day is free', async () => {
    seedSeat('t1', 'day-visitor', '2027-09-25');
    assert.equal((await post({ ticketType: 'day-visitor', chosenDay: '2027-09-25' })).status, 409);
    assert.equal((await post({ ticketType: 'day-visitor', chosenDay: '2027-09-24' })).status, 201);
  });
});
