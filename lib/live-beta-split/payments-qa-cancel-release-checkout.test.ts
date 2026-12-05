/**
 * The checkout route honours a released seat: a replay of a cancelled / failed / abandoned order is
 * refused like an expired one (so the buyer re-enters through capacity), and the per-buyer hold cap
 * ignores dead holds. The REAL route over the in-memory Firestore.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { NextRequest } from 'next/server';

import {
  addStubs,
  installStubs,
  resetState,
  spyEnv,
  state,
  timestampIn,
  type SpyEnv,
} from './payments-qa-harness';

let routeEnv: SpyEnv = spyEnv();

/* eslint-disable @typescript-eslint/no-require-imports */
const queries = require('../../sanity/queries') as Record<string, string>;

function sanityFetch(query: string): Promise<unknown> {
  if (query === queries['nationalShowSalesQuery']) return Promise.resolve({ salesOpen: true });
  if (query === queries['activeShowWindowQuery']) {
    return Promise.resolve([
      { _id: 'show-1', active: true, startDate: '2027-09-23', endDate: '2027-09-26' },
    ]);
  }
  if (query === queries['ticketTypeBySlugQuery']) {
    return Promise.resolve({
      slug: 'weekend-pass',
      active: true,
      price: 100,
      capacity: 500,
      show: { _ref: 'show-1' },
    });
  }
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

const route = require('../../app/api/tickets/checkout/route') as typeof import('../../app/api/tickets/checkout/route');
const termsMod = require('../checkout-terms') as typeof import('../checkout-terms');
const heldCap = require('../held-seat-cap') as typeof import('../held-seat-cap');
const constants = require('../tickets-constants') as typeof import('../tickets-constants');
/* eslint-enable @typescript-eslint/no-require-imports */

const RECOVERY_SECRET = 'fake-recovery-secret';
const BUYER_EMAIL = 'buyer@example.com';
const KEY = '00000000-0000-4000-8000-0000000000aa';
const savedRecovery = process.env['RECOVERY_TOKEN_SECRET'];
const savedFlag = process.env['LIVE_PAYMENTS_ENABLED'];
const realFetch = globalThis.fetch;
let requestCounter = 0;

function post(key: string = KEY): Promise<Response> {
  requestCounter += 1;
  const host = 'beta.saoc.co.za';
  const request = new NextRequest(`https://${host}/api/tickets/checkout`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host,
      'x-forwarded-host': host,
      'x-forwarded-for': `10.2.${Math.floor(requestCounter / 250)}.${requestCounter % 250}`,
      'idempotency-key': key,
    },
    body: JSON.stringify({
      showId: 'nationalShow',
      termsAccepted: true,
      termsVersion: termsMod.CURRENT_TERMS_VERSIONS.termsVersion,
      refundPolicyVersion: termsMod.CURRENT_TERMS_VERSIONS.refundPolicyVersion,
      lineItems: [{ ticketType: 'weekend-pass', attendeeName: 'Test Buyer', attendeeEmail: BUYER_EMAIL }],
    }),
  });
  return route.POST(request);
}

beforeEach(() => {
  resetState();
  routeEnv = spyEnv();
  process.env['RECOVERY_TOKEN_SECRET'] = RECOVERY_SECRET;
  delete process.env['LIVE_PAYMENTS_ENABLED'];
  state.headers = { host: 'beta.saoc.co.za' };
  state.store.seed('adminSettings', 'activePaymentGateway', { gateway: 'ozow' });
  globalThis.fetch = (async () => {
    throw new Error('QA harness: no network allowed');
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (savedRecovery === undefined) delete process.env['RECOVERY_TOKEN_SECRET'];
  else process.env['RECOVERY_TOKEN_SECRET'] = savedRecovery;
  if (savedFlag === undefined) delete process.env['LIVE_PAYMENTS_ENABLED'];
  else process.env['LIVE_PAYMENTS_ENABLED'] = savedFlag;
});

/** What lib/orders.ts leaves behind after a gateway verdict: the order and its positions stamped. */
function stampVerdictEverywhere(verdict: string): void {
  for (const row of state.store.all('orders')) row.data['gatewayReportedStatus'] = verdict;
  for (const row of state.store.all('tickets')) row.data['gatewayReportedStatus'] = verdict;
}

describe('an idempotent replay after a seat was released', () => {
  test('a live order still replays (the refusal below is not a dead route)', async () => {
    assert.equal((await post()).status, 201);
    assert.equal((await post()).status, 200);
    assert.equal(state.store.all('orders').length, 1);
  });

  for (const verdict of ['cancelled', 'failed', 'abandoned']) {
    test(`a ${verdict} order is refused like an expired one and re-signs nothing`, async () => {
      assert.equal((await post()).status, 201);
      stampVerdictEverywhere(verdict);
      const writesBefore = state.store.writes.length;
      const replay = await post();
      assert.equal(replay.status, 409);
      assert.deepEqual(await replay.json(), {
        error: 'This reservation expired. Please start again.',
        reservationExpired: true,
      });
      assert.equal(state.store.all('orders').length, 1);
      assert.equal(state.store.writes.length, writesBefore);
    });
  }

  test('a fresh key after a cancel goes through capacity and gets a new order', async () => {
    assert.equal((await post()).status, 201);
    stampVerdictEverywhere('cancelled');
    assert.equal((await post('00000000-0000-4000-8000-0000000000bb')).status, 201);
    assert.equal(state.store.all('orders').length, 2);
  });
});

describe('the per-buyer hold cap', () => {
  function seedHolds(count: number, verdict: string | null): void {
    const emailHash = heldCap.hashHoldBuyerEmail(RECOVERY_SECRET, heldCap.normaliseHoldEmail(BUYER_EMAIL));
    for (let index = 0; index < count; index += 1) {
      state.store.seed('tickets', `hold-${verdict ?? 'live'}-${index}`, {
        showId: 'show-1',
        status: 'reserved',
        ticketType: 'other-type',
        orderId: `other-${verdict ?? 'live'}-${index}`,
        expiresAt: timestampIn(25 * 60_000),
        [heldCap.HOLD_EMAIL_FIELD]: emailHash,
        ...(verdict ? { gatewayReportedStatus: verdict } : {}),
      });
    }
  }

  test('a buyer at the cap with live holds is refused (the next test is not a dead route)', async () => {
    seedHolds(constants.HELD_SEAT_CAP_PER_ACTOR, null);
    assert.equal((await post()).status, 429);
  });

  for (const verdict of ['cancelled', 'failed', 'abandoned']) {
    test(`${verdict} holds no longer count towards the cap`, async () => {
      seedHolds(constants.HELD_SEAT_CAP_PER_ACTOR, verdict);
      assert.equal((await post()).status, 201);
    });
  }

  test('dead holds beyond the cap do not hide live ones below it', async () => {
    seedHolds(constants.HELD_SEAT_CAP_PER_ACTOR + 5, 'cancelled');
    seedHolds(constants.HELD_SEAT_CAP_PER_ACTOR, null);
    assert.equal((await post()).status, 429);
  });

  test('Codex r3 boundary: 200 released holds do not lock the buyer out', async () => {
    seedHolds(200, 'cancelled');
    assert.equal((await post()).status, 201);
  });

  test('many pages of released holds still leave room for a live buyer under the ceiling', async () => {
    seedHolds(constants.BUYER_HOLD_SCAN_PAGE * 3 + 7, 'abandoned');
    assert.equal((await post()).status, 201);
  });

  test('live holds hidden behind released ones still hit the cap', async () => {
    seedHolds(constants.BUYER_HOLD_SCAN_PAGE + 5, 'failed');
    seedHolds(constants.HELD_SEAT_CAP_PER_ACTOR, null);
    assert.equal((await post()).status, 429);
  });

  const ceiling = constants.BUYER_HOLD_SCAN_PAGE * constants.BUYER_HOLD_SCAN_MAX_PAGES;
  for (const [count, status] of [
    [ceiling - 1, 201],
    [ceiling, 201],
    [ceiling + 1, 429],
  ] as const) {
    test(`${count} released holds (ceiling ${ceiling}) gives ${status}`, async () => {
      seedHolds(count, 'cancelled');
      assert.equal((await post()).status, status);
    });
  }
});
