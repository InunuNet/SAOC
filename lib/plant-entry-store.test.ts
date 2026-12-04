import assert from 'node:assert/strict';
import test from 'node:test';

import type { Firestore } from 'firebase-admin/firestore';

import { PLANT_ENTRY_COUNTER_PATH, commitPlantEntry } from './plant-entry-store.ts';
import type { PlantEntryDraft } from './plant-entry.ts';

const NOW = new Date('2027-01-10T08:00:00Z');
const MAX_ATTEMPTS = 5;

type Doc = Record<string, unknown>;

interface FakeRef {
  path: string;
}

/**
 * Optimistic-concurrency fake of the slice of Firestore the store uses. Every transaction reads at
 * a version; a commit whose reads are stale is aborted and the function retried, exactly as
 * Firestore does. get() yields to the event loop so two submits genuinely interleave.
 */
class FakeFirestore {
  readonly docs = new Map<string, Doc>();
  private readonly versions = new Map<string, number>();
  attempts = 0;

  doc(path: string): FakeRef {
    return { path };
  }

  collection(name: string): { doc(id: string): FakeRef } {
    return { doc: (id: string) => ({ path: `${name}/${id}` }) };
  }

  private version(path: string): number {
    return this.versions.get(path) ?? 0;
  }

  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      this.attempts += 1;
      const reads = new Map<string, number>();
      const writes: Array<() => void> = [];
      const tx: FakeTransaction = {
        get: async (ref) => {
          reads.set(ref.path, this.version(ref.path));
          await new Promise((resolve) => setImmediate(resolve));
          const data = this.docs.get(ref.path);
          return { exists: data !== undefined, data: () => data };
        },
        create: (ref, data) => {
          writes.push(() => {
            if (this.docs.has(ref.path)) throw new Error(`ALREADY_EXISTS ${ref.path}`);
            this.put(ref.path, data);
          });
        },
        set: (ref, data) => {
          writes.push(() => this.put(ref.path, data));
        },
      };
      const result = await fn(tx);
      const stale = [...reads].some(([path, seen]) => this.version(path) !== seen);
      if (stale) continue;
      for (const write of writes) write();
      return result;
    }
    throw new Error('transaction aborted too many times');
  }

  private put(path: string, data: Doc): void {
    this.docs.set(path, structuredClone(data));
    this.versions.set(path, this.version(path) + 1);
  }
}

interface FakeTransaction {
  get(ref: FakeRef): Promise<{ exists: boolean; data(): unknown }>;
  create(ref: FakeRef, data: Doc): void;
  set(ref: FakeRef, data: Doc): void;
}

function asDb(fake: FakeFirestore): Firestore {
  // The fake implements only the members commitPlantEntry calls; it is not a full Firestore.
  return fake as unknown as Firestore;
}

function draft(name = 'Lee-Ann', surname = 'McCleland', society = 'Walker Bay Orchid Society'): PlantEntryDraft {
  return {
    name,
    surname,
    societyName: society,
    contactCell: '+27821234567',
    email: 'grower@example.com',
    plants: [
      { plantName: 'A', classNumber: '1', nationalShowJudging: true, saocJudging: false },
      { plantName: 'B', classNumber: '2', nationalShowJudging: false, saocJudging: true },
    ],
    accepted: { diseaseRemoval: true, lateEntries: true, collection: true, declaration: true },
  } as unknown as PlantEntryDraft;
}

function findUndefined(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || value instanceof Date) return false;
  return Object.values(value as Record<string, unknown>).some(
    (child) => child === undefined || findUndefined(child),
  );
}

test('first entry takes number 1, creates the entry and the counter', async () => {
  const fake = new FakeFirestore();
  const result = await commitPlantEntry(asDb(fake), draft(), NOW);
  assert.deepEqual(result, { growerCode: 'LM1-SS', plantIds: ['LM1-SS-1', 'LM1-SS-2'] });
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 1 });
  const stored = fake.docs.get('plantEntries/LM1-SS');
  assert.ok(stored);
  assert.equal(stored.growerNumber, 1);
  assert.equal(findUndefined(stored), false);
});

test('numbers continue from the counter and are never reused', async () => {
  const fake = new FakeFirestore();
  await commitPlantEntry(asDb(fake), draft(), NOW);
  const second = await commitPlantEntry(asDb(fake), draft(), NOW);
  const third = await commitPlantEntry(asDb(fake), draft('Barry', 'Deutschman'), NOW);
  assert.equal(second.growerCode, 'LM2-SS');
  assert.equal(third.growerCode, 'BD3-SS');
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 3 });
});

test('two interleaved submits get different numbers; one retries', async () => {
  const fake = new FakeFirestore();
  const [a, b] = await Promise.all([
    commitPlantEntry(asDb(fake), draft(), NOW),
    commitPlantEntry(asDb(fake), draft(), NOW),
  ]);
  assert.notEqual(a.growerCode, b.growerCode);
  assert.deepEqual([a.growerCode, b.growerCode].sort(), ['LM1-SS', 'LM2-SS']);
  assert.ok(fake.attempts >= 3, `expected a retry, saw ${fake.attempts} attempts`);
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 2 });
  assert.equal(fake.docs.size, 3);
});

test('many interleaved submits: every code unique, counter equals the count', async () => {
  const fake = new FakeFirestore();
  const total = 4;
  const results = await Promise.all(
    Array.from({ length: total }, () => commitPlantEntry(asDb(fake), draft(), NOW)),
  );
  assert.equal(new Set(results.map((r) => r.growerCode)).size, total);
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: total });
});

test('an existing entry at the id makes create fail and the error is thrown', async () => {
  const fake = new FakeFirestore();
  fake.docs.set('plantEntries/LM1-SS', { taken: true });
  await assert.rejects(commitPlantEntry(asDb(fake), draft(), NOW), /ALREADY_EXISTS/);
  assert.equal(fake.docs.has(PLANT_ENTRY_COUNTER_PATH), false);
});

test('a corrupt counter throws and writes nothing', async () => {
  for (const bad of [{ last: 'x' }, { last: -1 }, { last: 1.5 }, {}, { last: Number.NaN }]) {
    const fake = new FakeFirestore();
    fake.docs.set(PLANT_ENTRY_COUNTER_PATH, bad);
    await assert.rejects(commitPlantEntry(asDb(fake), draft(), NOW), /counter/);
    assert.equal(fake.docs.size, 1);
  }
});

test('a draft the builder refuses throws and leaves the counter alone', async () => {
  const fake = new FakeFirestore();
  await assert.rejects(commitPlantEntry(asDb(fake), draft('3rd'), NOW));
  assert.equal(fake.docs.size, 0);
});
