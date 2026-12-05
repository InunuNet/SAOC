/**
 * A small in-memory stand-in for the slice of the Firestore Admin API the door-test code uses.
 * Test-only. It records every collection that is read or written, so a test can prove a path
 * never touched a real collection.
 */

import type { Firestore } from 'firebase-admin/firestore';

type Doc = Record<string, unknown>;
type Condition = { field: string; op: string; value: unknown };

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
      collectionName: name,
      update: async (fields: Doc) => {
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

  batch() {
    const pending: Array<() => void> = [];
    return {
      create: (ref: { id: string; collectionName: string }, data: Doc) => {
        pending.push(() => {
          this.writtenCollections.add(ref.collectionName);
          this.seed(ref.collectionName, ref.id, { ...data });
        });
      },
      commit: async () => {
        for (const apply of pending) apply();
      },
    };
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    const tx = {
      get: async (query: { get: () => Promise<unknown> }) => query.get(),
      update: (ref: { update: (fields: Doc) => Promise<void> }, fields: Doc) => {
        void ref.update(fields);
      },
    };
    return fn(tx);
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore; // the fake implements only the slice the code under test uses
  }
}
