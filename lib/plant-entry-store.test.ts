import assert from 'node:assert/strict';
import test from 'node:test';

import type { Firestore } from 'firebase-admin/firestore';

import {
  PLANT_ENTRY_BETA_COUNTER_PATH,
  PLANT_ENTRY_COUNTER_PATH,
  PLANT_ENTRY_SUBMISSIONS_COLLECTION,
  commitPlantEntry,
  type CommitOutcome,
} from './plant-entry-store.ts';
import { plantEntryDigest } from './plant-entry-digest.ts';
import type { PlantEntryDraft } from './plant-entry.ts';

const NOW = new Date('2027-01-10T08:00:00Z');
const MAX_ATTEMPTS = 5;
const TOKEN_A = '11111111-1111-4111-8111-111111111111';
const TOKEN_B = '22222222-2222-4222-8222-222222222222';
const TOKEN_C = '33333333-3333-4333-8333-333333333333';
const TOKEN_D = '44444444-4444-4444-8444-444444444444';

type Doc = Record<string, unknown>;
type Issued = Extract<CommitOutcome, { closed: false }>;

/** commitPlantEntry for the cases that must issue or replay an entry (never the closed outcome). */
async function commitEntry(
  db: Parameters<typeof commitPlantEntry>[0],
  input: Parameters<typeof commitPlantEntry>[1],
  now: Date,
  token: string,
  isOpen: Parameters<typeof commitPlantEntry>[4] = () => true,
): Promise<Issued> {
  const outcome = await commitPlantEntry(db, input, now, token, isOpen, 'live');
  if (outcome.closed) assert.fail('expected an entry, got the closed outcome');
  return outcome;
}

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

  /** A read made OUTSIDE any transaction: yields like a real get, sees committed data only. */
  async readOutsideTransaction(path: string): Promise<Doc | undefined> {
    await new Promise((resolve) => setImmediate(resolve));
    return this.docs.get(path);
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
  const result = await commitEntry(asDb(fake), draft(), NOW, TOKEN_A);
  assert.deepEqual(result, {
    growerCode: 'LM1-SS',
    plantIds: ['LM1-SS-1', 'LM1-SS-2'],
    closed: false,
    replayed: false,
    sameContent: true,
  });
  assert.deepEqual(fake.docs.get(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_A}`), {
    growerCode: 'LM1-SS',
    plantIds: ['LM1-SS-1', 'LM1-SS-2'],
    digest: plantEntryDigest(draft()),
    deployEnv: 'live',
  });
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 1 });
  const stored = fake.docs.get('plantEntries/LM1-SS');
  assert.ok(stored);
  assert.equal(stored.growerNumber, 1);
  assert.equal(findUndefined(stored), false);
});

test('numbers continue from the counter and are never reused', async () => {
  const fake = new FakeFirestore();
  await commitEntry(asDb(fake), draft(), NOW, TOKEN_A);
  const second = await commitEntry(asDb(fake), draft(), NOW, TOKEN_B);
  const third = await commitEntry(asDb(fake), draft('Barry', 'Deutschman'), NOW, TOKEN_C);
  assert.equal(second.growerCode, 'LM2-SS');
  assert.equal(third.growerCode, 'BD3-SS');
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 3 });
});

test('two interleaved submits get different numbers; one retries', async () => {
  const fake = new FakeFirestore();
  const [a, b] = await Promise.all([
    commitEntry(asDb(fake), draft(), NOW, TOKEN_A),
    commitEntry(asDb(fake), draft(), NOW, TOKEN_B),
  ]);
  assert.notEqual(a.growerCode, b.growerCode);
  assert.deepEqual([a.growerCode, b.growerCode].sort(), ['LM1-SS', 'LM2-SS']);
  assert.ok(fake.attempts >= 3, `expected a retry, saw ${fake.attempts} attempts`);
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 2 });
  assert.equal(fake.docs.size, 5); // two entries, two token records, one counter
});

test('many interleaved submits: every code unique, counter equals the count', async () => {
  const fake = new FakeFirestore();
  const total = 4;
  const tokens = [TOKEN_A, TOKEN_B, TOKEN_C, TOKEN_D];
  const results = await Promise.all(
    tokens.map((token) => commitEntry(asDb(fake), draft(), NOW, token)),
  );
  assert.equal(new Set(results.map((r) => r.growerCode)).size, total);
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: total });
});

test('an existing entry at the id makes create fail and the error is thrown', async () => {
  const fake = new FakeFirestore();
  fake.docs.set('plantEntries/LM1-SS', { taken: true });
  await assert.rejects(commitEntry(asDb(fake), draft(), NOW, TOKEN_A), /ALREADY_EXISTS/);
  assert.equal(fake.docs.has(PLANT_ENTRY_COUNTER_PATH), false);
});

test('a corrupt counter throws and writes nothing', async () => {
  for (const bad of [{ last: 'x' }, { last: -1 }, { last: 1.5 }, {}, { last: Number.NaN }]) {
    const fake = new FakeFirestore();
    fake.docs.set(PLANT_ENTRY_COUNTER_PATH, bad);
    await assert.rejects(commitEntry(asDb(fake), draft(), NOW, TOKEN_A), /counter/);
    assert.equal(fake.docs.size, 1);
  }
});

test('a draft the builder refuses throws and leaves the counter alone', async () => {
  const fake = new FakeFirestore();
  await assert.rejects(commitEntry(asDb(fake), draft('3rd'), NOW, TOKEN_A));
  assert.equal(fake.docs.size, 0);
});

test('R4: two concurrent submits with one token give one entry, one counter step, the same code', async () => {
  const fake = new FakeFirestore();
  const [a, b] = await Promise.all([
    commitEntry(asDb(fake), draft(), NOW, TOKEN_A),
    commitEntry(asDb(fake), draft(), NOW, TOKEN_A),
  ]);
  assert.equal(a.growerCode, b.growerCode);
  assert.deepEqual(a.plantIds, b.plantIds);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 1 });
  const entries = [...fake.docs.keys()].filter((path) => path.startsWith('plantEntries/'));
  assert.deepEqual(entries, ['plantEntries/LM1-SS']);
});

test('R4: a retry after a lost response returns the same code and writes nothing', async () => {
  const fake = new FakeFirestore();
  const first = await commitEntry(asDb(fake), draft(), NOW, TOKEN_A);
  const writesBefore = new Map(fake.docs);
  const retry = await commitEntry(asDb(fake), draft(), NOW, TOKEN_A);
  assert.equal(retry.growerCode, first.growerCode);
  assert.deepEqual(retry.plantIds, first.plantIds);
  assert.equal(retry.replayed, true);
  assert.equal(retry.sameContent, true);
  assert.deepEqual(fake.docs, writesBefore);
});

test('R4: different tokens give different entries', async () => {
  const fake = new FakeFirestore();
  const a = await commitEntry(asDb(fake), draft(), NOW, TOKEN_A);
  const b = await commitEntry(asDb(fake), draft(), NOW, TOKEN_B);
  assert.notEqual(a.growerCode, b.growerCode);
  assert.equal(a.replayed, false);
  assert.equal(b.replayed, false);
});

test('R4: a token record that is malformed throws instead of issuing a second entry', async () => {
  const fake = new FakeFirestore();
  fake.docs.set(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_A}`, { growerCode: 7 });
  await assert.rejects(commitEntry(asDb(fake), draft(), NOW, TOKEN_A), /malformed/);
  assert.equal(fake.docs.has(PLANT_ENTRY_COUNTER_PATH), false);
});

// The fake must be able to tell a transactional token read from one made outside the transaction.
// This is the mutant: it checks the token BEFORE the transaction opens, as a careless edit would.
async function commitWithTokenReadOutsideTransaction(
  fake: FakeFirestore,
  token: string,
): Promise<string> {
  const seen = await fake.readOutsideTransaction(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${token}`);
  if (seen !== undefined && typeof seen.growerCode === 'string') return seen.growerCode;
  const issued = await fake.runTransaction(async (tx) => {
    const counterRef = fake.doc(PLANT_ENTRY_COUNTER_PATH);
    const counter = (await tx.get(counterRef)).data() as { last?: number } | undefined;
    const number = (counter?.last ?? 0) + 1;
    const growerCode = `LM${number}-SS`;
    tx.create(fake.doc(`plantEntries/${growerCode}`), { growerCode });
    tx.create(fake.doc(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${token}`), { growerCode });
    tx.set(counterRef, { last: number });
    return growerCode;
  });
  return issued;
}

test('R4: the interleaving fake catches a token read moved outside the transaction', async () => {
  const mutantFake = new FakeFirestore();
  const mutant = await Promise.allSettled([
    commitWithTokenReadOutsideTransaction(mutantFake, TOKEN_A),
    commitWithTokenReadOutsideTransaction(mutantFake, TOKEN_A),
  ]);
  // Both reads see "no record" before either commits, so the mutant cannot replay: the loser
  // either fails on the existing token record or issues a second entry. It never returns the
  // first entry's code to both, which is what the real transaction does below.
  const codes = mutant.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  assert.ok(codes.length < 2 || codes[0] !== codes[1]);

  const realFake = new FakeFirestore();
  const real = await Promise.all([
    commitEntry(asDb(realFake), draft(), NOW, TOKEN_A),
    commitEntry(asDb(realFake), draft(), NOW, TOKEN_A),
  ]);
  assert.equal(real[0].growerCode, real[1].growerCode);
  assert.deepEqual(realFake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 1 });
});

test('T2: a replay with different content is flagged, writes nothing, and a plant line counts', async () => {
  const fake = new FakeFirestore();
  await commitEntry(asDb(fake), draft(), NOW, TOKEN_A);
  const before = new Map(fake.docs);
  const otherGrower = await commitEntry(asDb(fake), draft('Barry', 'Deutschman'), NOW, TOKEN_A);
  assert.equal(otherGrower.replayed, true);
  assert.equal(otherGrower.sameContent, false);
  const edited = draft();
  edited.plants[1] = { ...edited.plants[1], plantName: 'B corrected' };
  assert.equal((await commitEntry(asDb(fake), edited, NOW, TOKEN_A)).sameContent, false);
  const added = draft();
  added.plants.push({ plantName: 'C', classNumber: '3', nationalShowJudging: false, saocJudging: false });
  assert.equal((await commitEntry(asDb(fake), added, NOW, TOKEN_A)).sameContent, false);
  assert.deepEqual(fake.docs, before);
});

test('T2: a token record without a digest never counts as the same content', async () => {
  const fake = new FakeFirestore();
  fake.docs.set(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_A}`, {
    growerCode: 'LM1-SS',
    plantIds: ['LM1-SS-1'],
  });
  assert.equal((await commitEntry(asDb(fake), draft(), NOW, TOKEN_A)).sameContent, false);
});

test('T3: past the closing instant a new token is refused with nothing written; a replay still answers', async () => {
  const fake = new FakeFirestore();
  const open = () => true;
  const shut = () => false;
  const first = await commitEntry(asDb(fake), draft(), NOW, TOKEN_A, open);
  const before = new Map(fake.docs);
  const replay = await commitEntry(asDb(fake), draft(), NOW, TOKEN_A, shut);
  assert.equal(replay.growerCode, first.growerCode);
  assert.equal(replay.replayed, true);
  assert.equal(replay.sameContent, true);
  assert.deepEqual(await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_B, shut, 'live'), { closed: true });
  assert.deepEqual(fake.docs, before);
});

test('T2: the digest is stable under key order and trimmed whitespace, and differs on any field or line', () => {
  const base = draft();
  const reordered = {
    plants: base.plants.map((plant) => ({
      saocJudging: plant.saocJudging,
      nationalShowJudging: plant.nationalShowJudging,
      classNumber: ` ${plant.classNumber} `,
      plantName: `${plant.plantName}  `,
    })),
    email: ` ${base.email}`,
    contactCell: `${base.contactCell} `,
    societyName: base.societyName,
    surname: ` ${base.surname}`,
    name: `${base.name} `,
    accepted: base.accepted,
  } as PlantEntryDraft;
  assert.equal(plantEntryDigest(reordered), plantEntryDigest(base));
  assert.match(plantEntryDigest(base), /^[0-9a-f]{64}$/);

  const variants: PlantEntryDraft[] = [
    { ...base, name: 'Other' },
    { ...base, surname: 'Other' },
    { ...base, societyName: 'Cape Orchid Society' },
    { ...base, contactCell: '+27821234568' },
    { ...base, email: 'other@example.com' },
    { ...base, plants: base.plants.slice(0, 1) },
    { ...base, plants: [base.plants[1], base.plants[0]] },
    { ...base, plants: base.plants.map((plant, i) => (i === 0 ? { ...plant, plantName: 'Z' } : plant)) },
    { ...base, plants: base.plants.map((plant, i) => (i === 0 ? { ...plant, classNumber: '9' } : plant)) },
    { ...base, plants: base.plants.map((plant, i) => (i === 0 ? { ...plant, saocJudging: true } : plant)) },
    { ...base, plants: base.plants.map((plant, i) => (i === 0 ? { ...plant, nationalShowJudging: false } : plant)) },
  ];
  const digests = new Set([plantEntryDigest(base), ...variants.map(plantEntryDigest)]);
  assert.equal(digests.size, variants.length + 1);
});

// Split F5: the submission token is chosen by the client, so it can name a record the other
// environment issued. Each environment has its own token records: a beta write never touches a
// live record, and a live write is never blocked by a beta record.
test('SB1 a beta request using a live token is a new beta entry and leaves the live record alone', async () => {
  const fake = new FakeFirestore();
  const live = await commitEntry(asDb(fake), draft(), NOW, TOKEN_A);
  const liveRecord = structuredClone(fake.docs.get(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_A}`));
  const beta = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_A, () => true, 'beta');
  assert.equal(beta.closed === false && beta.replayed, false);
  assert.equal(beta.closed === false && beta.sameContent, true);
  assert.deepEqual(fake.docs.get(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_A}`), liveRecord);
  assert.ok(fake.docs.has(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/beta-${TOKEN_A}`));
  assert.equal(live.growerCode, 'LM1-SS');
});

test('SB2 a live request using a beta token is never blocked and leaks no beta code', async () => {
  const fake = new FakeFirestore();
  const beta = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_B, () => true, 'beta');
  assert.equal(beta.closed, false);
  const live = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_B, () => true, 'live');
  assert.equal(live.closed === false && live.replayed, false);
  assert.equal(live.closed === false && live.sameContent, true);
  assert.ok(fake.docs.has(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_B}`));
  assert.ok(fake.docs.has(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/beta-${TOKEN_B}`));
});

test('SB2b a live request replaces a beta record an older build left at the live token id', async () => {
  const fake = new FakeFirestore();
  fake.docs.set(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_B}`, {
    growerCode: 'ZZ9-XX',
    plantIds: ['ZZ9-XX-1'],
    digest: 'old',
    deployEnv: 'beta',
  });
  const live = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_B, () => true, 'live');
  assert.equal(live.closed === false && live.replayed, false);
  assert.equal(fake.docs.get(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_B}`)?.deployEnv, 'live');
});

test('SB2c a beta replay still finds a beta record an older build left at the bare token id', async () => {
  const fake = new FakeFirestore();
  fake.docs.set(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_B}`, {
    growerCode: 'ZZ9-XX',
    plantIds: ['ZZ9-XX-1'],
    digest: plantEntryDigest(draft()),
    deployEnv: 'beta',
  });
  const beta = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_B, () => true, 'beta');
  assert.equal(beta.closed === false && beta.replayed, true);
  assert.equal(beta.closed === false && beta.growerCode, 'ZZ9-XX');
});

test('SB2d a record with an unknown stamp at the live id blocks a live write and writes nothing', async () => {
  const fake = new FakeFirestore();
  fake.docs.set(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_B}`, {
    growerCode: 'ZZ9-XX',
    plantIds: ['ZZ9-XX-1'],
    digest: 'x',
    deployEnv: 'staging',
  });
  const before = structuredClone([...fake.docs]);
  const live = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_B, () => true, 'live');
  assert.deepEqual(live, { closed: false, growerCode: '', plantIds: [], replayed: true, sameContent: false });
  assert.deepEqual([...fake.docs], before);
});

test('SB3 a legacy token record with no stamp counts as live: live replays it, beta does not see it', async () => {
  const fake = new FakeFirestore();
  fake.docs.set(`${PLANT_ENTRY_SUBMISSIONS_COLLECTION}/${TOKEN_C}`, {
    growerCode: 'LM1-SS',
    plantIds: ['LM1-SS-1', 'LM1-SS-2'],
    digest: plantEntryDigest(draft()),
  });
  const live = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_C, () => true, 'live');
  assert.equal(live.closed === false && live.replayed, true);
  const beta = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_C, () => true, 'beta');
  assert.equal(beta.closed === false && beta.replayed, false);
});

test('SB4 a same-environment replay is unchanged', async () => {
  const fake = new FakeFirestore();
  await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_D, () => true, 'beta');
  const again = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_D, () => true, 'beta');
  assert.equal(again.closed === false && again.replayed, true);
  assert.equal(again.closed === false && again.sameContent, true);
});

// Split F5: the grower counter is per environment; the live id is unchanged.
test('SC1 a beta entry spends the beta counter, never the live one, and keeps its own doc id', async () => {
  const fake = new FakeFirestore();
  const beta = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_A, () => true, 'beta');
  assert.equal(beta.closed === false && beta.growerCode, 'LM1-SS');
  assert.equal(PLANT_ENTRY_COUNTER_PATH, 'plantEntryCounters/growerNumber');
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_BETA_COUNTER_PATH), { last: 1 });
  assert.equal(fake.docs.has(PLANT_ENTRY_COUNTER_PATH), false);
  assert.ok(fake.docs.has('plantEntries/beta-LM1-SS'));
  assert.equal(fake.docs.has('plantEntries/LM1-SS'), false);
});

test('SC2 beta and live number independently and their entries do not collide', async () => {
  const fake = new FakeFirestore();
  await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_A, () => true, 'beta');
  await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_B, () => true, 'beta');
  const live = await commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_C, () => true, 'live');
  assert.equal(live.closed === false && live.growerCode, 'LM1-SS');
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_COUNTER_PATH), { last: 1 });
  assert.deepEqual(fake.docs.get(PLANT_ENTRY_BETA_COUNTER_PATH), { last: 2 });
  assert.ok(fake.docs.has('plantEntries/LM1-SS'));
});

test('SC3 an unknown environment throws and touches no counter', async () => {
  const fake = new FakeFirestore();
  // The type forbids it; this is the runtime guard for a value that slipped through.
  const unknown = 'unknown' as unknown as 'live';
  await assert.rejects(
    commitPlantEntry(asDb(fake), draft(), NOW, TOKEN_A, () => true, unknown),
    /environment must be live or beta/,
  );
  assert.equal(fake.docs.size, 0);
});
