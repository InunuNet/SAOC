/**
 * A buyer who cancels (or fails / abandons) at the gateway frees the seat at once, read-side only:
 * the verdict writer stamps the order's position docs, the seat count ignores a dead `reserved`
 * hold, `status` is never written, and a late Complete still settles. The REAL lib/orders.ts and
 * lib/data/tickets.ts over the in-memory Firestore.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { addStubs, installStubs, resetState, state, timestampIn } from './payments-qa-harness';

addStubs({ '../firebase-admin.ts': { initAdmin: () => ({}) } });
installStubs();

/* eslint-disable @typescript-eslint/no-require-imports */
const tickets = require('../data/tickets') as typeof import('../data/tickets');
const orders = require('../orders') as typeof import('../orders');
const pool = require('../data/pool-remaining') as typeof import('../data/pool-remaining');
/* eslint-enable @typescript-eslint/no-require-imports */

const SHOW = 'show-1';
const TYPE = 'weekend-pass';
const ORDER = 'order-1';
const NOW = timestampIn(0);

function seedOrderWithSeat(extra: Record<string, unknown> = {}): void {
  state.store.seed('orders', ORDER, { status: 'reserved', gateway: 'ozow', gatewayReportedStatus: null });
  state.store.seed('tickets', 't-1', {
    showId: SHOW,
    orderId: ORDER,
    status: 'reserved',
    ticketType: TYPE,
    chosenDay: null,
    expiresAt: timestampIn(25 * 60_000),
    ...extra,
  });
}

async function report(status: 'cancelled' | 'failed' | 'abandoned' | 'paid') {
  return orders.markOrderGatewayVerdictByPaymentId(
    {
      orderId: ORDER,
      status,
      now: NOW,
      expectedGateway: 'ozow',
      known: { gateway: 'ozow', gatewayReportedStatus: null },
    },
    { db: state.store.db() as unknown as import('../orders').OrdersFirestoreRwLike }
  );
}

async function sold(): Promise<number> {
  return (await tickets.getSoldCountsByTicketType(SHOW))[TYPE] ?? 0;
}

beforeEach(() => resetState());

describe('release the seat when the buyer cancels at the gateway', () => {
  test('a live hold with no verdict keeps its seat until expiresAt', async () => {
    seedOrderWithSeat();
    assert.equal(await sold(), 1);
  });

  for (const verdict of ['cancelled', 'failed', 'abandoned'] as const) {
    test(`a ${verdict} verdict frees the seat immediately and never writes status`, async () => {
      seedOrderWithSeat();
      assert.deepEqual(await report(verdict), { recorded: true, orderId: ORDER });
      assert.equal(await sold(), 0);
      assert.equal(state.store.get('tickets', 't-1')?.['status'], 'reserved');
      assert.equal(state.store.get('orders', ORDER)?.['status'], 'reserved');
      assert.equal(state.store.get('tickets', 't-1')?.['gatewayReportedStatus'], verdict);
    });
  }

  test('a ticket without the verdict field fails closed and still counts', async () => {
    seedOrderWithSeat();
    state.store.seed('tickets', 't-2', {
      showId: SHOW,
      orderId: 'other',
      status: 'reserved',
      ticketType: TYPE,
      expiresAt: timestampIn(60_000),
    });
    assert.equal(await sold(), 2);
  });

  test('a late Complete after a cancel still counts as paid', async () => {
    seedOrderWithSeat();
    await report('cancelled');
    Object.assign(state.store.get('tickets', 't-1') ?? {}, { status: 'paid' });
    assert.equal(await sold(), 1);
  });

  test('the day-qualified counter frees the seat too', async () => {
    seedOrderWithSeat({ ticketType: 'day-visitor', chosenDay: '2027-09-24' });
    await report('cancelled');
    const counts = await tickets.getSoldCountsByTicketTypeAndDay(SHOW, new Set(['day-visitor']));
    assert.deepEqual(counts, {});
  });

  test('the last seat can be reserved right after another buyer cancels', async () => {
    seedOrderWithSeat();
    const args = { poolKeyBase: TYPE, chosenDay: null, requiresDaySelection: false, capacity: 1, showId: SHOW };
    assert.equal(await pool.getPoolRemaining(args), 0);
    await report('cancelled');
    assert.equal(await pool.getPoolRemaining(args), 1);
  });
});
