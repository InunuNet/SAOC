/**
 * Independent live/beta suite, check 13: beta seats and stock never consume live capacity.
 * The REAL lib/data/tickets.ts and lib/data/pool-remaining.ts over an in-memory Firestore.
 */
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { addStubs, installStubs, resetState, state, timestampIn } from './payments-qa-harness';

addStubs({ '../firebase-admin.ts': { initAdmin: () => ({}) } });
installStubs();

/* eslint-disable @typescript-eslint/no-require-imports */
const tickets = require('../data/tickets') as typeof import('../data/tickets');
const pool = require('../data/pool-remaining') as typeof import('../data/pool-remaining');
/* eslint-enable @typescript-eslint/no-require-imports */

const SHOW = 'show-1';
let counter = 0;

function seat(stamp: unknown, extra: Record<string, unknown> = {}): void {
  counter += 1;
  state.store.seed('tickets', `t-${counter}`, {
    showId: SHOW,
    status: 'paid',
    ticketType: 'weekend-pass',
    chosenDay: null,
    ...(stamp === undefined ? {} : { issuedInTestMode: stamp }),
    ...extra,
  });
}

beforeEach(() => {
  resetState();
  counter = 0;
});

describe('check 13: capacity by environment', () => {
  test('beta seats (true and missing) never count in live; live seats never count in beta', async () => {
    seat(true);
    seat(true, { status: 'reserved', expiresAt: timestampIn(60_000) });
    seat(undefined);
    seat(false);
    seat(false, { status: 'checked-in' });
    assert.deepEqual(await tickets.getSoldCountsByTicketType(SHOW, undefined, 'live'), { 'weekend-pass': 2 });
    assert.deepEqual(await tickets.getSoldCountsByTicketType(SHOW, undefined, 'beta'), { 'weekend-pass': 3 });
    assert.deepEqual(await tickets.getSoldCountsByTicketType(SHOW, undefined, 'local'), { 'weekend-pass': 3 });
  });

  test('a malformed stamp holds its seat in every environment (fail safe)', async () => {
    for (const stamp of [null, 'false', 0, {}]) seat(stamp);
    for (const env of ['live', 'beta', 'local', 'unknown'] as const) {
      assert.equal((await tickets.getSoldCountsByTicketType(SHOW, undefined, env))['weekend-pass'], 4, env);
    }
  });

  test('an unknown request environment counts every seat', async () => {
    seat(true);
    seat(false);
    assert.equal((await tickets.getSoldCountsByTicketType(SHOW, undefined, 'unknown'))['weekend-pass'], 2);
  });

  test('a flooded beta cannot sell out a live pool: 1000 beta seats leave live remaining untouched', async () => {
    for (let i = 0; i < 1000; i += 1) seat(true, { ticketType: 'day-visitor', chosenDay: '2027-09-24' });
    seat(false, { ticketType: 'day-visitor', chosenDay: '2027-09-24' });
    const args = {
      poolKeyBase: 'day-visitor',
      chosenDay: '2027-09-24',
      requiresDaySelection: true,
      capacity: 1000,
      showId: SHOW,
    };
    assert.equal(await pool.getPoolRemaining({ ...args, env: 'live' }), 999);
    assert.equal(await pool.getPoolRemaining({ ...args, env: 'beta' }), 0);
  });

  test('the day-qualified counter obeys the same rule', async () => {
    seat(true, { ticketType: 'day-visitor', chosenDay: '2027-09-24' });
    seat(false, { ticketType: 'day-visitor', chosenDay: '2027-09-24' });
    const live = await tickets.getSoldCountsByTicketTypeAndDay(SHOW, new Set(['day-visitor']), undefined, 'live');
    assert.deepEqual(live, { 'day-visitor::2027-09-24': 1 });
  });

  test('an expired beta reservation and a live paid seat: live counts only the live seat', async () => {
    seat(true, { status: 'reserved', expiresAt: timestampIn(-60_000) });
    seat(false);
    assert.equal((await tickets.getSoldCountsByTicketType(SHOW, undefined, 'live'))['weekend-pass'], 1);
  });
});
