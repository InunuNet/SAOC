import assert from 'node:assert/strict';
import test from 'node:test';

import type { Firestore } from 'firebase-admin/firestore';

import { clearCheckinTestingCache, getCheckinTestingState } from './resolve';
import { planCheckinTestingChange } from './switch';
import { writeCheckinTestingChange } from './write';

type Stored = Record<string, Record<string, Record<string, unknown>>>;

/** Fake Firestore: a transaction's writes land only if its callback finishes without throwing. */
function fakeDb(options: { failLogCreate?: boolean } = {}) {
  const stored: Stored = {};
  let autoId = 0;
  const db = {
    collection: (name: string) => ({
      doc: (id?: string) => ({ collection: name, id: id ?? `auto-${(autoId += 1)}` }),
    }),
    runTransaction: async (fn: (tx: unknown) => Promise<void>) => {
      const pending: Array<[string, string, Record<string, unknown>]> = [];
      const tx = {
        set: (ref: { collection: string; id: string }, data: Record<string, unknown>) =>
          pending.push([ref.collection, ref.id, data]),
        create: (ref: { collection: string; id: string }, data: Record<string, unknown>) => {
          if (options.failLogCreate) throw new Error('create failed');
          pending.push([ref.collection, ref.id, data]);
        },
      };
      await fn(tx);
      for (const [collection, id, data] of pending) {
        (stored[collection] ??= {})[id] = data;
      }
    },
  };
  return { db: db as unknown as Pick<Firestore, 'collection' | 'runTransaction'>, stored }; // test fake: only the two members the writer calls
}

const NOW = new Date('2026-12-10T08:00:00.000Z');
const ACTOR = { uid: 'u-owner', email: 'owner@example.invalid' };

function onPlan() {
  const plan = planCheckinTestingChange({ on: true, durationHours: 48, now: NOW, env: 'beta', actor: ACTOR });
  assert.equal(plan.ok, true);
  if (!plan.ok) throw new Error('plan refused');
  return plan;
}

test('one change writes the switch document and exactly one log record', async () => {
  const { db, stored } = fakeDb();
  await writeCheckinTestingChange(db, onPlan());
  assert.equal(Object.keys(stored['checkinTesting'] ?? {}).join(), 'beta');
  assert.equal(stored['checkinTesting']?.['live'], undefined);
  const logs = Object.values(stored['checkinTestingLog'] ?? {});
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], {
    env: 'beta',
    action: 'on',
    at: NOW,
    endsAt: new Date('2026-12-12T08:00:00.000Z'),
    byUid: 'u-owner',
    byEmail: 'owner@example.invalid',
  });
});

test('no written field is undefined', async () => {
  const { db, stored } = fakeDb();
  const off = planCheckinTestingChange({ on: false, now: NOW, env: 'live', actor: { uid: 'u', email: null } });
  if (!off.ok) throw new Error('plan refused');
  await writeCheckinTestingChange(db, off);
  for (const docs of Object.values(stored)) {
    for (const data of Object.values(docs)) {
      for (const value of Object.values(data)) assert.notEqual(value, undefined);
    }
  }
});

test('a failing log write leaves the switch document unchanged', async () => {
  const { db, stored } = fakeDb({ failLogCreate: true });
  await assert.rejects(writeCheckinTestingChange(db, onPlan()), /create failed/);
  assert.equal(stored['checkinTesting'], undefined);
  assert.equal(stored['checkinTestingLog'], undefined);
});

test('a write drops the instance cache so the next gate re-reads', async () => {
  clearCheckinTestingCache('beta');
  let reads = 0;
  const read = async () => (reads += 1, undefined);
  await getCheckinTestingState('beta', NOW, read);
  const { db } = fakeDb();
  await writeCheckinTestingChange(db, onPlan());
  await getCheckinTestingState('beta', NOW, read);
  assert.equal(reads, 2);
});
