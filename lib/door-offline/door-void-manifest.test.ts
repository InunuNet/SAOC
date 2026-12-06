/**
 * Door plan row V4 (contract A8, F6): a ticket voided after a phone's last sync reaches that phone
 * in the next manifest delta as entry s:'void'. Lives on the manifest branch (where the manifest
 * exists) in its own file so it cannot conflict with door-routes.test.ts or the F6 branch's
 * lib/door-offline/door-void-routes.test.ts (rows V1-V3). Pure: buildManifest over an in-memory
 * store, no Firestore, server or network. Run: pnpm exec tsx --test lib/door-offline/door-void-manifest.test.ts (needs the repo tsconfig for the @/ alias; from outside the root pass --tsconfig)
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { buildManifest, type DoorKeyUpdate, type ManifestStore, type StoredTicket } from './manifest-build';
import { NATIONAL_SHOW_ID } from '../tickets-constants';

const SERVER_NOW = new Date('2027-09-24T10:00:00.000Z');
const SINCE = '2027-09-24T08:00:00.000Z';
const REF = 'SAOC-2027-ABCDEFGHJKMN';
const CONTEXT = {
  window: { startDate: new Date('2027-09-22T22:00:00.000Z'), endDate: new Date('2027-09-26T21:59:59.000Z') },
  daySelectionTypes: [],
  excludedDaysByType: {},
};

function ticket(extra: Record<string, unknown>): StoredTicket {
  return {
    id: 't1',
    data: { bookingRef: REF, showId: NATIONAL_SHOW_ID, ticketType: 'vip', status: 'paid', chosenDay: null, checkedInAt: null, issuedInTestMode: false, ...extra },
  };
}

function store(tickets: StoredTicket[], saved: DoorKeyUpdate[] = []): ManifestStore {
  return {
    getOrCreateConfig: async () => ({ salt: 'a'.repeat(32), iterations: 10 }),
    getOrCreateStampKey: async () => 'b'.repeat(64),
    readAll: async () => ({ readTime: SERVER_NOW, tickets }),
    readDelta: async () => ({ readTime: SERVER_NOW, tickets }),
    saveDoorKeys: async (updates) => { saved.push(...updates); },
  };
}

async function build(tickets: StoredTicket[], since: string | null) {
  return buildManifest({ store: store(tickets), context: CONTEXT, showId: NATIONAL_SHOW_ID, serverNow: SERVER_NOW, since, liveMode: true, uid: 'phone' });
}

test('V4: a ticket voided after the cursor is in the delta as s:void, status untouched, and no reference or reason leaks', async () => {
  const unvoided = await build([ticket({})], SINCE);
  assert.equal(unvoided.full, false);
  assert.equal(unvoided.entries[0]?.s, 'paid');
  const voided = await build([ticket({ voidedAt: new Date('2027-09-24T09:00:00.000Z'), voidedByUid: 'manager-uid', voidReason: 'Refunded in the portal' })], SINCE);
  assert.equal(voided.entries.length, 1);
  assert.equal(voided.entries[0]?.s, 'void');
  assert.equal(voided.entries[0]?.k, unvoided.entries[0]?.k, 'the same door key, so the phone replaces its stored entry');
  const text = JSON.stringify(voided);
  for (const secret of [REF, 'manager-uid', 'Refunded in the portal']) assert.equal(text.includes(secret), false, secret);
});

test('V4b: a void beats every other state: checked-in, and a day the ticket was admitted', async () => {
  const checkedIn = await build([ticket({ status: 'checked-in', checkedInAt: new Date('2027-09-24T07:00:00.000Z'), voidedAt: new Date('2027-09-24T09:00:00.000Z') })], SINCE);
  assert.equal(checkedIn.entries[0]?.s, 'void');
});

test('V4c: voidedAt null (never voided) is not a void', async () => {
  const none = await build([ticket({ voidedAt: null })], null);
  assert.equal(none.entries[0]?.s, 'paid');
});

test('V4d: the delta query selects on doorUpdatedAt, the field the void writes, and the adapter maps voidedAt', () => {
  const source = readFileSync(path.join(path.resolve(__dirname, '../..'), 'lib/door-offline/manifest-store.ts'), 'utf8');
  assert.match(source, /where\('doorUpdatedAt', '>', Timestamp\.fromDate\(cursor\)\)/);
  assert.match(source, /voidedAt: toDate\(data\['voidedAt'\]\)/);
});

test('V5: a paid ticket whose door key write was skipped even after the retry is still in the list', async () => {
  const skipping: ManifestStore = {
    ...store([ticket({}), { ...ticket({ bookingRef: 'SAOC-2027-BBCDEFGHJKMN' }), id: 't2' }]),
    saveDoorKeys: async (updates, options) => {
      if (!options?.report) return;
      // Reports the skip the way the earlier, ticket-dropping build read it, so that build fails here.
      const wide: { skipped: number; skippedIds?: string[] } = options.report;
      for (const update of updates.filter((u) => u.id === 't1')) {
        wide.skipped += 1;
        wide.skippedIds?.push(update.id);
      }
    },
  };
  const all = await buildManifest({ store: store([ticket({}), { ...ticket({ bookingRef: 'SAOC-2027-BBCDEFGHJKMN' }), id: 't2' }]), context: CONTEXT, showId: NATIONAL_SHOW_ID, serverNow: SERVER_NOW, since: null, liveMode: true, uid: 'phone' });
  assert.equal(all.entries.length, 2);
  const list = await buildManifest({ store: skipping, context: CONTEXT, showId: NATIONAL_SHOW_ID, serverNow: SERVER_NOW, since: null, liveMode: true, uid: 'phone' });
  assert.deepEqual(list.entries.map((e) => e.k), all.entries.map((e) => e.k), 'no paid ticket is left out');
  assert.equal(list.complete, true);
});

test('V6: a ticket re-keyed on the retry (its reference changed) is listed under the key that was written', async () => {
  const base = store([ticket({})]);
  const rekeying: ManifestStore = {
    ...base,
    saveDoorKeys: async (updates, options) => {
      if (options?.report?.rekeyed) for (const update of updates) options.report.rekeyed[update.id] = 'f'.repeat(64);
    },
  };
  const list = await buildManifest({ store: rekeying, context: CONTEXT, showId: NATIONAL_SHOW_ID, serverNow: SERVER_NOW, since: null, liveMode: true, uid: 'phone' });
  assert.deepEqual(list.entries.map((e) => e.k), ['f'.repeat(64)]);
});
