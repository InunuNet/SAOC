/**
 * A small in-memory stand-in for the slice of the Firestore Admin API the door-test code uses.
 * Test-only. It records every collection that is read or written, so a test can prove a path
 * never touched a real collection.
 */

import type { Firestore } from 'firebase-admin/firestore';

type Doc = Record<string, unknown>;
type Condition = { field: string; op: string; value: unknown };
type DocRef = { id: string; collectionName: string };
const MAX_TRANSACTION_ATTEMPTS = 5;
type DocSnap = { exists: boolean; data(): Doc | undefined };
type QuerySnap = { empty: boolean; docs: Array<{ id: string; ref: DocRef; data(): Doc }> };
type FakeQuery = { get(): Promise<QuerySnap> };

export interface FakeTransaction {
  get(ref: DocRef): Promise<DocSnap>;
  get(query: FakeQuery): Promise<QuerySnap>;
  set(ref: DocRef, data: Doc): void;
  create(ref: DocRef, data: Doc): void;
  update(ref: DocRef, fields: Doc): void;
}

function comparable(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis(); // Firestore Timestamp in a test document
  }
  return value;
}

export class FakeFirestore {
  readonly store = new Map<string, Map<string, Doc>>();
  readonly readCollections = new Set<string>();
  readonly writtenCollections = new Set<string>();
  /** A document update that sets any of these fields throws, like a failed bookkeeping write. */
  readonly failUpdatesWith = new Set<string>();
  private nextId = 1;

  rows(name: string): Array<{ id: string; data: Doc }> {
    return [...(this.store.get(name) ?? new Map<string, Doc>())].map(([id, data]) => ({ id, data }));
  }

  seed(name: string, id: string, data: Doc): void {
    if (!this.store.has(name)) this.store.set(name, new Map());
    this.store.get(name)?.set(id, data);
  }

  private makeRef(name: string, id: string) {
    return {
      id,
      path: `${name}/${id}`,
      collectionName: name,
      update: async (fields: Doc) => {
        if (Object.keys(fields).some((key) => this.failUpdatesWith.has(key))) throw new Error('fake update failure');
        this.writtenCollections.add(name);
        Object.assign(this.store.get(name)?.get(id) ?? {}, fields);
      },
    };
  }

  private makeQuery(name: string, conditions: Condition[], max: number | null) {
    const run = () => {
      this.readCollections.add(name);
      const matches = this.rows(name).filter(({ data }) =>
        conditions.every(({ field, op, value }) => {
          const actual = comparable(data[field]);
          const wanted = comparable(value);
          if (op === '==') return actual === wanted;
          if (op === '>=') return typeof actual === 'number' && typeof wanted === 'number' && actual >= wanted;
          return false;
        }),
      );
      return max === null ? matches : matches.slice(0, max);
    };
    const query = {
      where: (field: string, op: string, value: unknown) =>
        this.makeQuery(name, [...conditions, { field, op, value }], max),
      limit: (count: number) => this.makeQuery(name, conditions, count),
      count: () => ({ get: async () => ({ data: () => ({ count: run().length }) }) }),
      get: async () => this.snapshotOf(name, run()),
    };
    return query;
  }

  private snapshotOf(name: string, matches: Array<{ id: string; data: Doc }>) {
    return {
      empty: matches.length === 0,
      docs: matches.map(({ id, data }) => ({ id, ref: this.makeRef(name, id), data: () => data })),
    };
  }

  collection(name: string) {
    return {
      doc: (id?: string) => this.makeRef(name, id ?? `doc${this.nextId++}`),
      add: async (data: Doc) => {
        const id = `doc${this.nextId++}`;
        this.writtenCollections.add(name);
        this.seed(name, id, data);
        return { id };
      },
      where: (field: string, op: string, value: unknown) => this.makeQuery(name, [{ field, op, value }], null),
    };
  }

  /**
   * Optimistic transaction like Firestore's: reads record the version of each document, writes
   * are buffered, and the commit re-runs the callback if a document read has changed meanwhile.
   */
  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt++) {
      const reads = new Map<string, number>();
      const writes: Array<() => void> = [];
      const tx: FakeTransaction = {
        get: (async (target: DocRef | FakeQuery) => {
          if (!('collectionName' in target)) return target.get();
          reads.set(`${target.collectionName}/${target.id}`, this.versionOf(target.collectionName, target.id));
          const data = this.store.get(target.collectionName)?.get(target.id);
          await Promise.resolve(); // yield, so concurrent callers interleave their reads
          return { exists: data !== undefined, data: () => data };
        }) as FakeTransaction['get'], // one runtime function serves both overloads
        set: (ref, data) => {
          writes.push(() => this.write(ref.collectionName, ref.id, { ...data }));
        },
        create: (ref, data) => {
          writes.push(() => this.write(ref.collectionName, ref.id, { ...data }));
        },
        update: (ref, fields) => {
          writes.push(() =>
            this.write(ref.collectionName, ref.id, { ...(this.store.get(ref.collectionName)?.get(ref.id) ?? {}), ...fields }),
          );
        },
      };
      const result = await fn(tx);
      const stale = [...reads].some(([key, version]) => {
        const [name, id] = key.split('/');
        return this.versionOf(name, id) !== version;
      });
      if (stale) continue;
      for (const apply of writes) apply();
      return result;
    }
    throw new Error('fake transaction kept conflicting');
  }

  private versions = new Map<string, number>();

  private versionOf(name: string, id: string): number {
    return this.versions.get(`${name}/${id}`) ?? 0;
  }

  private write(name: string, id: string, data: Doc): void {
    this.writtenCollections.add(name);
    this.seed(name, id, data);
    this.versions.set(`${name}/${id}`, this.versionOf(name, id) + 1);
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore; // the fake implements only the slice the code under test uses
  }
}
