/**
 * Shared harness for the independent live/beta payments suite (payments-qa.test.ts).
 *
 * Written by the QA test author, not the dev. The REAL route and library source runs; only the
 * edges are replaced: Firestore (an in-memory store), the Firebase Admin initialiser, mail and
 * receipt side effects, Sanity and next/headers. Nothing here reaches a network, a real Firestore
 * or a real gateway, and no real key value exists: the keys are fixed fake strings.
 *
 * Mechanism: Module._load is wrapped so a named set of specifiers resolve to stubs. Everything
 * else (lib/deploy-env, lib/payments/*, lib/ozow, lib/orders, lib/tickets-notification, the
 * routes) loads from the repo through tsx.
 */
import Module from 'node:module';

import { Timestamp } from 'firebase-admin/firestore';

export type Json = Record<string, unknown>;

// ---- an in-memory Firestore ---------------------------------------------------------------

interface DocRecord {
  id: string;
  data: Json;
}

let autoIdCounter = 0;

function millisOf(value: unknown): number | null {
  const toMillis = (value as { toMillis?: () => number } | null)?.toMillis;
  return typeof toMillis === 'function' ? toMillis.call(value) : null;
}

/** Equality plus the range operators a Timestamp filter needs; any other operator is equality. */
function matchesFilter(actual: unknown, op: string, expected: unknown): boolean {
  if (op === '>' || op === '>=' || op === '<' || op === '<=') {
    const a = millisOf(actual);
    const b = millisOf(expected);
    if (a === null || b === null) return false;
    return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : a <= b;
  }
  return actual === expected;
}

export class FakeStore {
  readonly collections = new Map<string, Map<string, Json>>();
  readonly writes: Array<{ collection: string; id: string; op: string; patch: Json }> = [];
  /** Count of document and query reads, so a test can prove a refusal read nothing. */
  reads = 0;
  private chain: Promise<unknown> = Promise.resolve();

  seed(collection: string, id: string, data: Json): void {
    this.bucket(collection).set(id, { ...data });
  }

  get(collection: string, id: string): Json | undefined {
    return this.collections.get(collection)?.get(id);
  }

  all(collection: string): DocRecord[] {
    return [...(this.collections.get(collection)?.entries() ?? [])].map(([id, data]) => ({ id, data }));
  }

  private bucket(collection: string): Map<string, Json> {
    let found = this.collections.get(collection);
    if (!found) {
      found = new Map();
      this.collections.set(collection, found);
    }
    return found;
  }

  private docRef(collection: string, id: string) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the in-memory store is captured by the ref objects it hands out
    const store = this;
    return {
      id,
      path: `${collection}/${id}`,
      async get() {
        store.reads += 1;
        const data = store.get(collection, id);
        return { exists: data !== undefined, id, data: () => data, ref: this };
      },
      async update(patch: Json) {
        const data = store.get(collection, id);
        if (!data) throw new Error(`NOT_FOUND ${collection}/${id}`);
        Object.assign(data, patch);
        store.writes.push({ collection, id, op: 'update', patch });
      },
      async set(value: Json) {
        store.bucket(collection).set(id, { ...value });
        store.writes.push({ collection, id, op: 'set', patch: value });
      },
      async create(value: Json) {
        if (store.get(collection, id)) throw new Error(`ALREADY_EXISTS ${collection}/${id}`);
        store.bucket(collection).set(id, { ...value });
        store.writes.push({ collection, id, op: 'create', patch: value });
      },
    };
  }

  /** Set to fail the next batch commit, atomically (nothing from that batch is applied). */
  failNextBatchCommit = false;

  private query(
    collection: string,
    filters: Array<[string, string, unknown]>,
    max: number | null,
    after: string | null = null
  ) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the in-memory store is captured by the ref objects it hands out
    const store = this;
    const run = (): DocRecord[] => {
      const rows = store
        .all(collection)
        .filter((row) => filters.every(([field, op, value]) => matchesFilter(row.data[field], op, value)));
      const start = after === null ? 0 : rows.findIndex((row) => row.id === after) + 1;
      const rest = rows.slice(start);
      return max === null ? rest : rest.slice(0, max);
    };
    const snapshot = () => {
      store.reads += 1;
      const rows = run();
      return {
        empty: rows.length === 0,
        size: rows.length,
        docs: rows.map((row) => ({
          id: row.id,
          exists: true,
          data: () => row.data,
          ref: store.docRef(collection, row.id),
        })),
      };
    };
    return {
      where: (field: string, op: string, value: unknown) => store.query(collection, [...filters, [field, op, value]], max, after),
      limit: (n: number) => store.query(collection, filters, n, after),
      startAfter: (snap: { id: string }) => store.query(collection, filters, max, snap.id),
      async get() {
        return snapshot();
      },
      __snapshot: snapshot,
    };
  }

  /** The object `getFirestore()` returns. */
  db() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the in-memory store is captured by the ref objects it hands out
    const store = this;
    return {
      collection(name: string) {
        return {
          doc: (id?: string) => store.docRef(name, id ?? `auto-${++autoIdCounter}`),
          where: (field: string, op: string, value: unknown) => store.query(name, [[field, op, value]], null),
          limit: (n: number) => store.query(name, [], n),
        };
      },
      batch() {
        const pending: Array<() => void> = [];
        return {
          update(ref: { path: string; id: string }, patch: Json) {
            const [collection, id] = ref.path.split('/');
            pending.push(() => {
              const data = store.get(collection, id);
              if (!data) throw new Error(`NOT_FOUND ${collection}/${id}`);
              Object.assign(data, patch);
              store.writes.push({ collection, id, op: 'update', patch });
            });
          },
          async commit() {
            if (store.failNextBatchCommit) {
              store.failNextBatchCommit = false;
              throw new Error('QA harness: batch commit failed');
            }
            for (const apply of pending) apply();
          },
        };
      },
      // Transactions are serialised, so two deliveries cannot interleave a read and a write.
      runTransaction<T>(fn: (tx: Json) => Promise<T> | T): Promise<T> {
        const run = async (): Promise<T> => {
          const tx = {
            async get(target: { get?: () => Promise<unknown>; __snapshot?: () => unknown }) {
              return target.__snapshot ? target.__snapshot() : (target.get as () => Promise<unknown>)();
            },
            update(ref: { update: (patch: Json) => Promise<void> }, patch: Json) {
              void ref.update(patch);
            },
            set(ref: { set: (value: Json) => Promise<void> }, value: Json) {
              void ref.set(value);
            },
            create(ref: { set: (value: Json) => Promise<void> }, value: Json) {
              void ref.set(value);
            },
          };
          return fn(tx);
        };
        const next = store.chain.then(run, run);
        store.chain = next.catch(() => undefined);
        return next;
      },
    };
  }
}

// ---- module stubs -------------------------------------------------------------------------

export interface HarnessState {
  store: FakeStore;
  headers: Record<string, string>;
  mail: Json[];
  fetchCalls: string[];
  fetchBody: unknown;
}

export const state: HarnessState = {
  store: new FakeStore(),
  headers: {},
  mail: [],
  fetchCalls: [],
  fetchBody: [],
};

export function resetState(): void {
  state.store = new FakeStore();
  state.headers = {};
  state.mail = [];
  state.fetchCalls = [];
  state.fetchBody = [];
}

class ReceiptSendTimeoutError extends Error {}

// eslint-disable-next-line @typescript-eslint/no-require-imports -- synchronous load of the real module so the stub spreads it
const realFirestore = require('firebase-admin/firestore') as Json;

const stubs: Record<string, unknown> = {
  'firebase-admin/firestore': { ...realFirestore, getFirestore: () => state.store.db() },
  '@/lib/firebase-admin': { initAdmin: () => ({}) },
  '@/lib/confirmation-email': {
    deliverConfirmationEmailAfterCommit: async (send: () => Promise<void>) => {
      await send();
    },
    sendConfirmationEmail: async (input: Json, options: Json) => {
      state.mail.push({ kind: 'receipt', input, options });
    },
  },
  '@/lib/ticket-sale-admin-notice': {
    sendTicketSaleAdminNotice: async (input: Json) => {
      state.mail.push({ kind: 'admin', input });
    },
  },
  '@/lib/late-settlement-capacity': { loadLateSettlementCapacity: async () => null },
  '@/lib/late-settlement-flag': { flagLateSettlement: async () => undefined },
  '@/lib/receipt-record': {
    ReceiptSendTimeoutError,
    recordReceiptOutcome: async () => undefined,
  },
  '@/lib/ticket-pdf-data': { loadChosenDays: async () => new Map() },
  '@/lib/ticket-order-fields': { buildOrderEmailFields: () => ({}) },
  'next/headers': {
    headers: async () => new Headers(state.headers),
    cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  },
};

let installed = false;

/** Add or replace a stub (route-level suites add their own). */
export function addStubs(extra: Record<string, unknown>): void {
  Object.assign(stubs, extra);
}

export function installStubs(): void {
  if (installed) return;
  installed = true;
  const moduleInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const original = moduleInternals._load;
  moduleInternals._load = function patched(request: string, parent: unknown, isMain: boolean) {
    if (Object.hasOwn(stubs, request)) return stubs[request];
    return original.call(this, request, parent, isMain);
  };
}

// ---- fixtures -----------------------------------------------------------------------------

/** Fake key values only. Names are the real ones; the values mean nothing anywhere. */
export const FAKE_ENV: Record<string, string> = {
  OZOW_SITE_CODE: 'LIVE-SITE',
  OZOW_PRIVATE_KEY: 'fake-live-private-key',
  OZOW_API_KEY: 'fake-live-api',
  OZOW_SANDBOX_SITE_CODE: 'TEST-SITE',
  OZOW_SANDBOX_PRIVATE_KEY: 'fake-sandbox-private-key',
  OZOW_SANDBOX_API_KEY: 'fake-sandbox-api',
};
export const LIVE_NAMES = ['OZOW_SITE_CODE', 'OZOW_PRIVATE_KEY', 'OZOW_API_KEY'];
export const SANDBOX_NAMES = ['OZOW_SANDBOX_SITE_CODE', 'OZOW_SANDBOX_PRIVATE_KEY', 'OZOW_SANDBOX_API_KEY'];

export interface SpyEnv {
  env: Record<string, string | undefined>;
  reads: string[];
}

/** An environment that records every key NAME read from it (never a value). */
export function spyEnv(overrides: Record<string, string | undefined> = {}): SpyEnv {
  const reads: string[] = [];
  const env = new Proxy({ ...FAKE_ENV, ...overrides } as Record<string, string | undefined>, {
    get(target, property) {
      if (typeof property === 'string') reads.push(property);
      return target[property as string];
    },
  });
  return { env, reads };
}

export function timestampIn(ms: number): Timestamp {
  return Timestamp.fromMillis(Date.now() + ms);
}
