import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Firestore } from 'firebase-admin/firestore';

import { deriveDoorKeys, doorScanProof } from '@/lib/door-offline/door-key';
import { signDoorListStamp } from '@/lib/door-offline/list-stamp';
import { isDecidedOutcome } from '@/lib/door-offline/offline-audit';
import { processQueuedEvent, type BatchContext } from '@/lib/door-offline/batch-process';
import type { QueuedEvent } from '@/lib/door-offline/reconcile';

type Doc = Record<string, unknown>;

const KEY = 'a'.repeat(64);
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const UPLOAD_AT = new Date('2027-09-24T12:00:00+02:00');
const BOOKING_REF = 'SAOC-2027-ABCDEFGHJKMN';
const SHOW_ID = 'show1';
const STAMP_KEY = 'b'.repeat(64);
const SALT = 'cc'.repeat(16);
const TEST_ITERATIONS = 1;

/** The slice of Firestore the batch transaction touches: doc get/create/set, one-key queries. */
class MiniFirestore {
  readonly store = new Map<string, Map<string, Doc>>();
  updates = 0;

  seed(collection: string, id: string, data: Doc): void {
    if (!this.store.has(collection)) this.store.set(collection, new Map());
    this.store.get(collection)?.set(id, data);
  }

  get(collection: string, id: string): Doc | undefined {
    return this.store.get(collection)?.get(id);
  }

  collection(name: string) {
    return {
      doc: (id: string) => ({ kind: 'doc' as const, collection: name, id }),
      where: (field: string, _op: string, value: unknown) => ({
        kind: 'query' as const,
        collection: name,
        field,
        value,
        limit: function limit() {
          return this;
        },
      }),
    };
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const tx = {
      get: async (ref: { kind: string; collection: string; id?: string; field?: string; value?: unknown }) => {
        if (ref.kind === 'doc') {
          const data = this.get(ref.collection, ref.id ?? '');
          return { exists: data !== undefined, data: () => data };
        }
        const rows = [...(this.store.get(ref.collection) ?? new Map<string, Doc>())].filter(
          ([, data]) => data[ref.field ?? ''] === ref.value
        );
        return {
          empty: rows.length === 0,
          docs: rows.map(([id, data]) => ({ ref: { kind: 'doc', collection: ref.collection, id }, data: () => data })),
        };
      },
      update: (ref: { collection: string; id: string }, fields: Doc) => {
        this.updates += 1;
        Object.assign(this.get(ref.collection, ref.id) ?? {}, fields);
      },
      create: (ref: { collection: string; id: string }, data: Doc) => {
        if (this.get(ref.collection, ref.id)) throw new Error('already exists');
        this.seed(ref.collection, ref.id, data);
      },
      set: (ref: { collection: string; id: string }, data: Doc) => this.seed(ref.collection, ref.id, data),
    };
    return fn(tx);
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore; // the mini store implements only the slice under test
  }
}

/** A genuine upload: a list stamp signed by the server key and a proof derived from the reference. */
async function event(): Promise<QueuedEvent> {
  const { scanKey } = await deriveDoorKeys(BOOKING_REF, SALT, TEST_ITERATIONS);
  return {
    eventId: EVENT_ID,
    deviceId: 'device-1',
    k: KEY,
    outcome: 'admit',
    day: null,
    deviceScannedAt: new Date('2027-09-24T10:00:00+02:00'),
    clockOffsetMs: 0,
    scannedByUid: 'door1',
    listStamp: signDoorListStamp(STAMP_KEY, SHOW_ID, new Date('2027-09-24T09:00:00+02:00')),
    scanProof: await doorScanProof(scanKey, EVENT_ID, KEY),
    manifestServerNow: null,
  };
}

function ctx(): BatchContext {
  return {
    context: {
      window: { startDate: new Date('2027-09-23T00:00:00+02:00'), endDate: new Date('2027-09-26T23:59:59+02:00') },
      daySelectionTypes: ['day-visitor'],
      excludedDaysByType: {},
    } as BatchContext['context'], // only the three fields the reconcile reads
    showId: SHOW_ID,
    liveMode: true,
    env: 'live',
    ticketEnv: 'live',
    testing: null,
    uploadServerNow: UPLOAD_AT,
    uploaderUid: 'door1',
    verifiers: { stampKey: STAMP_KEY, salt: SALT, iterations: TEST_ITERATIONS },
  };
}

function seedTicket(db: MiniFirestore): void {
  db.seed('tickets', 't1', {
    doorKey: KEY,
    bookingRef: BOOKING_REF,
    showId: SHOW_ID,
    orderId: 'o1',
    ticketType: 'weekend-pass',
    status: 'paid',
    issuedInTestMode: false,
    chosenDay: null,
    checkIns: null,
    checkedInAt: null,
  });
}

function auditOutcome(db: MiniFirestore): unknown {
  return db.get('checkinAttempts', EVENT_ID)?.['outcome'];
}

test('infra-error, malformed and not-authorized decide nothing; admits and final refusals do', () => {
  for (const undecided of ['infra-error', 'malformed', 'not-authorized']) {
    assert.equal(isDecidedOutcome(undecided), false, undecided);
  }
  for (const decided of ['admit', 'already-checked-in', 'not-found', 'void', 'wrong_day']) {
    assert.equal(isDecidedOutcome(decided), true, decided);
  }
  assert.equal(isDecidedOutcome(undefined), false);
});

test('D1: an infra-error left under the event id does not stop the upload admitting, once', async () => {
  const db = new MiniFirestore();
  seedTicket(db);
  db.seed('checkinAttempts', EVENT_ID, { outcome: 'infra-error', eventId: EVENT_ID });

  const first = await processQueuedEvent(await event(), ctx(), db.asFirestore());
  assert.equal(first.recorded, true);
  assert.notEqual(first.conflict, 'duplicate-upload');
  assert.equal(db.get('tickets', 't1')?.['status'], 'checked-in');
  assert.equal(auditOutcome(db), 'admit');
  assert.equal(db.updates, 1);

  const replay = await processQueuedEvent(await event(), ctx(), db.asFirestore());
  assert.equal(replay.recorded, false);
  assert.equal(replay.conflict, 'duplicate-upload');
  assert.equal(db.updates, 1, 'a replay after success changes nothing');
  assert.equal(auditOutcome(db), 'admit');
});

test('D1: a first upload with no prior record admits, and a replay changes nothing', async () => {
  const db = new MiniFirestore();
  seedTicket(db);
  const first = await processQueuedEvent(await event(), ctx(), db.asFirestore());
  assert.equal(first.conflict, null);
  assert.equal(db.get('tickets', 't1')?.['status'], 'checked-in');
  const before = JSON.stringify([...db.store.get('tickets') ?? []]);
  const replay = await processQueuedEvent(await event(), ctx(), db.asFirestore());
  assert.equal(replay.conflict, 'duplicate-upload');
  assert.equal(JSON.stringify([...db.store.get('tickets') ?? []]), before);
});

test('D1: a decided online record under the event id still makes the upload a no-op', async () => {
  const db = new MiniFirestore();
  seedTicket(db);
  db.seed('checkinAttempts', EVENT_ID, { outcome: 'admit', eventId: EVENT_ID });
  const result = await processQueuedEvent(await event(), ctx(), db.asFirestore());
  assert.equal(result.conflict, 'duplicate-upload');
  assert.equal(db.updates, 0);
});

test('B: a wrong scan proof is recorded as no-scan-proof-at-sync and admits nobody', async () => {
  const db = new MiniFirestore();
  seedTicket(db);
  const forged = { ...(await event()), scanProof: '0'.repeat(64) };
  const result = await processQueuedEvent(forged, ctx(), db.asFirestore());
  assert.equal(result.recorded, true);
  assert.equal(result.conflict, 'no-scan-proof-at-sync');
  assert.equal(db.get('tickets', 't1')?.['status'], 'paid');
  assert.equal(db.updates, 0);
  assert.equal(JSON.stringify(db.get('checkinAttempts', EVENT_ID)).includes('scanProof'), false);
});

test('B: a missing scan proof is never applied', async () => {
  const db = new MiniFirestore();
  seedTicket(db);
  const result = await processQueuedEvent({ ...(await event()), scanProof: null }, ctx(), db.asFirestore());
  assert.equal(result.conflict, 'no-scan-proof-at-sync');
  assert.equal(db.updates, 0);
});

test('C: a stamp signed with another key is unverified-time-at-sync, recorded, not applied', async () => {
  const db = new MiniFirestore();
  seedTicket(db);
  const other = signDoorListStamp('d'.repeat(64), SHOW_ID, new Date('2027-09-24T09:00:00+02:00'));
  const result = await processQueuedEvent({ ...(await event()), listStamp: other }, ctx(), db.asFirestore());
  assert.equal(result.conflict, 'unverified-time-at-sync');
  assert.equal(db.get('checkinAttempts', EVENT_ID)?.['clockSuspect'], true);
  assert.equal(db.updates, 0);
});

test('C: a missing stamp key or stamp leaves the event unverified', async () => {
  const db = new MiniFirestore();
  seedTicket(db);
  const noKey: BatchContext = { ...ctx(), verifiers: { stampKey: null, salt: SALT, iterations: TEST_ITERATIONS } };
  const result = await processQueuedEvent(await event(), noKey, db.asFirestore());
  assert.equal(result.conflict, 'unverified-time-at-sync');
  assert.equal(db.updates, 0);
});
