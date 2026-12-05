/**
 * Live/beta split, door train routes from main: the void decision and the door list follow the
 * request's environment. Pure: decideTicketVoid and buildManifest over an in-memory store.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildManifest, type ManifestStore, type StoredTicket } from '../door-offline/manifest-build';
import { decideTicketVoid } from '../ticket-void';
import { NATIONAL_SHOW_ID } from '../tickets-constants';

const NOW = new Date('2027-09-24T10:00:00.000Z');
const ACTOR = { uid: 'manager-uid', email: null };
const CONTEXT = {
  window: { startDate: new Date('2027-09-22T22:00:00.000Z'), endDate: new Date('2027-09-26T21:59:59.000Z') },
  daySelectionTypes: [],
  excludedDaysByType: {},
};

function data(issuedInTestMode: unknown): Record<string, unknown> {
  return {
    bookingRef: 'SAOC-2027-ABCDEFGHJKMN',
    showId: NATIONAL_SHOW_ID,
    ticketType: 'vip',
    status: 'paid',
    chosenDay: null,
    checkedInAt: null,
    issuedInTestMode,
  };
}

function decideIn(env: 'beta' | 'live' | 'local', stamp: unknown) {
  return decideTicketVoid({
    ticketId: 't1',
    data: data(stamp),
    request: { bookingRef: 'SAOC-2027-ABCDEFGHJKMN', reason: null },
    actor: ACTOR,
    now: NOW,
    env,
  });
}

test('void by id: the other environment answers not-found before any write', () => {
  assert.equal(decideIn('beta', false).kind, 'not-found');
  assert.equal(decideIn('local', false).kind, 'not-found');
  assert.equal(decideIn('live', true).kind, 'not-found');
  assert.equal(decideIn('live', undefined).kind, 'not-found');
});

test('void by id: a ticket of the request environment is still voided', () => {
  assert.equal(decideIn('live', false).kind, 'apply');
  assert.equal(decideIn('beta', true).kind, 'apply');
  assert.equal(decideIn('local', undefined).kind, 'apply');
});

function store(tickets: StoredTicket[]): ManifestStore {
  return {
    getOrCreateConfig: async () => ({ salt: 'a'.repeat(32), iterations: 10 }),
    getOrCreateStampKey: async () => 'b'.repeat(64),
    readAll: async () => ({ readTime: NOW, tickets }),
    readDelta: async () => ({ readTime: NOW, tickets }),
    saveDoorKeys: async () => undefined,
  };
}

function stored(id: string, ref: string, stamp: unknown): StoredTicket {
  return { id, data: { ...data(stamp), bookingRef: ref } };
}

async function listIn(env: 'beta' | 'live' | 'local', liveMode: boolean) {
  const tickets = [stored('live1', 'SAOC-2027-AAAAAAAAAAAA', false), stored('beta1', 'SAOC-2027-BBBBBBBBBBBB', true)];
  return buildManifest({
    store: store(tickets),
    context: CONTEXT,
    showId: NATIONAL_SHOW_ID,
    serverNow: NOW,
    since: null,
    liveMode,
    env,
    uid: 'phone',
  });
}

test('door list: beta carries no live ticket, live keeps its own rules', async () => {
  const betaList = await listIn('beta', false);
  assert.equal(betaList.entries.length, 1);
  const localList = await listIn('local', false);
  assert.equal(localList.entries.length, 1);
  // Live is untouched by the filter: main's liveMode rules decide what a live phone holds.
  const liveList = await listIn('live', true);
  const unfiltered = await buildManifest({
    store: store([stored('live1', 'SAOC-2027-AAAAAAAAAAAA', false), stored('beta1', 'SAOC-2027-BBBBBBBBBBBB', true)]),
    context: CONTEXT,
    showId: NATIONAL_SHOW_ID,
    serverNow: NOW,
    since: null,
    liveMode: true,
    uid: 'phone',
  });
  assert.deepEqual(liveList.entries, unfiltered.entries);
});
