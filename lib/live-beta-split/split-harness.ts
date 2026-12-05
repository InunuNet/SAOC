/**
 * Test harness for the F5 suite (views-mail-env.test.ts): runs the REAL route handlers and mail
 * builders against an in-memory Firestore, a capturing Resend and a stubbed admin session. No
 * server, network, build or browser.
 *
 * It must be the FIRST import of a test file: it installs a Module._load hook that answers the
 * few outside dependencies (firebase-admin, resend, the admin session, the secret store, Sanity)
 * before any route is required. Everything else is the real source, loaded through tsx.
 * Run: pnpm exec tsx --test lib/live-beta-split/views-mail-env.test.ts
 */
import Module from 'node:module';
import path from 'node:path';

type Doc = Record<string, unknown>;

const ROOT = path.resolve(__dirname, '../..');

// ---------------------------------------------------------------------------------------------
// In-memory Firestore
// ---------------------------------------------------------------------------------------------

class FakeTimestamp {
  constructor(private readonly date: Date) {}
  static now(): FakeTimestamp {
    return new FakeTimestamp(new Date());
  }
  static fromDate(date: Date): FakeTimestamp {
    return new FakeTimestamp(date);
  }
  static fromMillis(ms: number): FakeTimestamp {
    return new FakeTimestamp(new Date(ms));
  }
  toDate(): Date {
    return this.date;
  }
  toMillis(): number {
    return this.date.getTime();
  }
}

interface Sentinel {
  __sentinel: 'serverTimestamp' | 'increment' | 'delete' | 'arrayUnion' | 'arrayRemove';
  value?: unknown;
}

const FakeFieldValue = {
  serverTimestamp: (): Sentinel => ({ __sentinel: 'serverTimestamp' }),
  increment: (n: number): Sentinel => ({ __sentinel: 'increment', value: n }),
  delete: (): Sentinel => ({ __sentinel: 'delete' }),
  arrayUnion: (...items: unknown[]): Sentinel => ({ __sentinel: 'arrayUnion', value: items }),
  arrayRemove: (...items: unknown[]): Sentinel => ({ __sentinel: 'arrayRemove', value: items }),
};

function isSentinel(value: unknown): value is Sentinel {
  return typeof value === 'object' && value !== null && '__sentinel' in value;
}

function resolveValue(current: unknown, value: unknown): unknown {
  if (!isSentinel(value)) return value;
  switch (value.__sentinel) {
    case 'serverTimestamp':
      return new Date();
    case 'increment':
      return (typeof current === 'number' ? current : 0) + Number(value.value);
    case 'arrayUnion': {
      const base = Array.isArray(current) ? current : [];
      return [...base, ...(value.value as unknown[]).filter((item) => !base.includes(item))];
    }
    case 'arrayRemove': {
      const drop = value.value as unknown[];
      return (Array.isArray(current) ? current : []).filter((item) => !drop.includes(item));
    }
    default:
      return undefined;
  }
}

function setPath(target: Doc, dotted: string, value: unknown): void {
  const parts = dotted.split('.');
  let cursor = target;
  for (const part of parts.slice(0, -1)) {
    const next = cursor[part];
    if (typeof next !== 'object' || next === null) cursor[part] = {};
    cursor = cursor[part] as Doc;
  }
  const last = parts[parts.length - 1];
  if (isSentinel(value) && value.__sentinel === 'delete') delete cursor[last];
  else cursor[last] = resolveValue(cursor[last], value);
}

function applyPatch(base: Doc, patch: Doc): Doc {
  const next: Doc = { ...base };
  for (const [key, value] of Object.entries(patch)) setPath(next, key, value);
  return next;
}

function applySet(data: Doc, merge: boolean, base: Doc | undefined): Doc {
  if (merge && base) return applyPatch(base, data);
  const next: Doc = {};
  for (const [key, value] of Object.entries(data)) setPath(next, key, value);
  return next;
}

export class FakeStore {
  docs = new Map<string, Doc>();
  /** One entry per write that reached the store: "<kind> <path>". */
  writes: string[] = [];
  /** Every document path read by id (a document get, in or out of a transaction). */
  reads: string[] = [];
  /** Every query that ran: the collection path and its where clauses as "field op value". An empty list is a whole-collection read. */
  queries: Array<{ collection: string; wheres: string[] }> = [];
  /** How many transactions were opened. */
  transactions = 0;

  reset(): void {
    this.transactions = 0;
    this.docs.clear();
    this.writes = [];
    this.reads = [];
    this.queries = [];
  }

  /** Forgets what was read so far (keeps the documents), to assert on one operation. */
  clearReads(): void {
    this.reads = [];
    this.queries = [];
  }

  seed(docPath: string, data: Doc): void {
    this.docs.set(docPath, structuredCloneDoc(data));
  }

  get(docPath: string): Doc | undefined {
    const hit = this.docs.get(docPath);
    return hit === undefined ? undefined : { ...hit };
  }

  /** A deep, comparable copy of every document, for unchanged-state assertions. */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of [...this.docs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      out[key] = JSON.stringify(value, (_k, v: unknown) => (v instanceof Date ? v.toISOString() : v));
    }
    return out;
  }

  write(kind: string, docPath: string, next: Doc | null): void {
    this.writes.push(`${kind} ${docPath}`);
    if (next === null) this.docs.delete(docPath);
    else this.docs.set(docPath, next);
  }
}

function structuredCloneDoc(data: Doc): Doc {
  return { ...data };
}

export const store = new FakeStore();

class FakeSnapshot {
  constructor(
    readonly id: string,
    private readonly stored: Doc | undefined,
    readonly ref: FakeDocRef,
  ) {}
  get exists(): boolean {
    return this.stored !== undefined;
  }
  data(): Doc | undefined {
    return this.stored === undefined ? undefined : { ...this.stored };
  }
}

class FakeDocRef {
  readonly id: string;
  constructor(readonly path: string) {
    this.id = path.split('/').pop() ?? '';
  }
  async get(): Promise<FakeSnapshot> {
    store.reads.push(this.path);
    return new FakeSnapshot(this.id, store.docs.get(this.path), this);
  }
  async set(data: Doc, options?: { merge?: boolean }): Promise<void> {
    store.write('set', this.path, applySet(data, options?.merge === true, store.docs.get(this.path)));
  }
  async create(data: Doc): Promise<void> {
    if (store.docs.has(this.path)) throw new Error(`ALREADY_EXISTS ${this.path}`);
    store.write('create', this.path, applySet(data, false, undefined));
  }
  async update(patch: Doc): Promise<void> {
    const base = store.docs.get(this.path);
    if (base === undefined) throw new Error(`NOT_FOUND ${this.path}`);
    store.write('update', this.path, applyPatch(base, patch));
  }
  async delete(): Promise<void> {
    store.write('delete', this.path, null);
  }
}

type Filter = (data: Doc) => boolean;

function fieldOf(data: Doc, field: string): unknown {
  return field.split('.').reduce<unknown>((acc, part) => (acc as Doc | undefined)?.[part], data);
}

function matches(op: string, actual: unknown, expected: unknown): boolean {
  switch (op) {
    case '==':
      return actual === expected;
    case '!=':
      return actual !== expected;
    case 'in':
      return Array.isArray(expected) && expected.includes(actual);
    case 'array-contains':
      return Array.isArray(actual) && actual.includes(expected);
    case '>':
      return (actual as number) > (expected as number);
    case '>=':
      return (actual as number) >= (expected as number);
    case '<':
      return (actual as number) < (expected as number);
    case '<=':
      return (actual as number) <= (expected as number);
    default:
      throw new Error(`fake firestore: unsupported operator ${op}`);
  }
}

class FakeQuery {
  constructor(
    protected readonly collectionPath: string,
    private readonly filters: Filter[] = [],
    private readonly max: number | null = null,
    private readonly wheres: string[] = [],
  ) {}
  where(field: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(
      this.collectionPath,
      [...this.filters, (data) => matches(op, fieldOf(data, field), value)],
      this.max,
      [...this.wheres, `${field} ${op} ${String(value)}`],
    );
  }
  orderBy(): FakeQuery {
    return this;
  }
  limit(n: number): FakeQuery {
    return new FakeQuery(this.collectionPath, this.filters, n, this.wheres);
  }
  private rows(): FakeSnapshot[] {
    const prefix = `${this.collectionPath}/`;
    const out: FakeSnapshot[] = [];
    for (const [key, data] of store.docs) {
      if (!key.startsWith(prefix) || key.slice(prefix.length).includes('/')) continue;
      if (this.filters.every((filter) => filter(data))) {
        out.push(new FakeSnapshot(key.slice(prefix.length), data, new FakeDocRef(key)));
      }
    }
    return this.max === null ? out : out.slice(0, this.max);
  }
  async get(): Promise<{ docs: FakeSnapshot[]; empty: boolean; size: number }> {
    store.queries.push({ collection: this.collectionPath, wheres: [...this.wheres] });
    const docs = this.rows();
    return { docs, empty: docs.length === 0, size: docs.length };
  }
  count(): { get(): Promise<{ data(): { count: number } }> } {
    return { get: async () => ({ data: () => ({ count: this.rows().length }) }) };
  }
}

let autoId = 0;

class FakeCollection extends FakeQuery {
  doc(id: string = `auto${(autoId += 1)}`): FakeDocRef {
    return new FakeDocRef(`${this.collectionPath}/${id}`);
  }
}

class FakeTransaction {
  async get(target: FakeDocRef | FakeQuery): Promise<unknown> {
    return target.get();
  }
  set(ref: FakeDocRef, data: Doc, options?: { merge?: boolean }): this {
    void ref.set(data, options);
    return this;
  }
  create(ref: FakeDocRef, data: Doc): this {
    void ref.create(data);
    return this;
  }
  update(ref: FakeDocRef, patch: Doc): this {
    void ref.update(patch);
    return this;
  }
  delete(ref: FakeDocRef): this {
    void ref.delete();
    return this;
  }
}

class FakeDb {
  collection(name: string): FakeCollection {
    return new FakeCollection(name);
  }
  doc(docPath: string): FakeDocRef {
    return new FakeDocRef(docPath);
  }
  async runTransaction<T>(fn: (tx: FakeTransaction) => Promise<T>): Promise<T> {
    store.transactions += 1;
    return fn(new FakeTransaction());
  }
}

// ---------------------------------------------------------------------------------------------
// Capturing mail
// ---------------------------------------------------------------------------------------------

export interface SentMail {
  to: string | string[];
  subject: string;
  /** What sendEmail hands the provider since the render moved inside it: finished html and text. */
  html: string;
  text: string;
  from: string;
  replyTo?: string;
}

export const mail = {
  sent: [] as SentMail[],
  reset(): void {
    this.sent = [];
  },
};

class FakeResend {
  emails = {
    send: async (payload: SentMail): Promise<{ error: null }> => {
      mail.sent.push(payload);
      return { error: null };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Module hook
// ---------------------------------------------------------------------------------------------

export const secrets: Record<string, string> = {
  RESEND_API_KEY: 're_test_key',
  VENDOR_STAND_PAYMENT_TOKEN_SECRET: 'test-secret-test-secret-test-secret-123',
  VENDOR_REGISTRATION_TOKEN_SECRET: 'test-secret-test-secret-test-secret-456',
};

export const session = {
  current: { ok: true, decodedToken: { uid: 'admin-1', email: 'admin@example.com' } } as unknown,
};

export const sanityCalls: string[] = [];

function key(absolute: string): string {
  return absolute.replace(/\.(tsx?|mts|cts|js|mjs)$/, '').replace(/\/index$/, '');
}

const STUBS = new Map<string, unknown>([
  ['firebase-admin/firestore', {
    getFirestore: () => new FakeDb(),
    FieldValue: FakeFieldValue,
    Timestamp: FakeTimestamp,
  }],
  ['resend', { Resend: FakeResend }],
  [key(path.join(ROOT, 'lib/firebase-admin')), { initAdmin: () => ({}), getStorageBucketName: () => undefined }],
  [key(path.join(ROOT, 'lib/secrets')), { getSecret: (name: string) => secrets[name], secretsEnv: () => ({}) }],
  [key(path.join(ROOT, 'lib/admin-auth')), {
    getAdminSession: async () => session.current,
    hasCapability: () => true,
    isAdminToken: () => true,
  }],
  [key(path.join(ROOT, 'lib/show-window-lookup')), {
    resolveShowWindowLookup: async () => () => null,
    resolveShowWindowLookupStrict: async () => () => null,
  }],
  [key(path.join(ROOT, 'lib/vendor-listing-sanity')), {
    SanityNotConfiguredError: class SanityNotConfiguredError extends Error {},
    createListingSanityClient: () => {
      sanityCalls.push('createListingSanityClient');
      return {
        fetch: async () => null,
        createIfNotExists: async (doc: { _id: string }) => {
          sanityCalls.push(`createIfNotExists ${doc._id}`);
          return doc;
        },
      };
    },
  }],
]);

interface ModuleWithLoad {
  _load(request: string, parent: { filename?: string } | null, isMain: boolean): unknown;
}

const moduleInternals = Module as unknown as ModuleWithLoad;
const originalLoad = moduleInternals._load;

moduleInternals._load = function patchedLoad(request, parent, isMain) {
  let lookup: string | null = null;
  if (request.startsWith('@/')) lookup = key(path.join(ROOT, request.slice(2)));
  else if (request.startsWith('.') && parent?.filename) lookup = key(path.resolve(path.dirname(parent.filename), request));
  else lookup = request;
  const stub = lookup === null ? undefined : STUBS.get(lookup);
  if (stub !== undefined) return stub;
  return originalLoad.call(this, request, parent, isMain);
};

export function resetWorld(): void {
  store.reset();
  mail.reset();
  sanityCalls.length = 0;
  secrets['VENDOR_STAND_PAYMENT_TOKEN_SECRET'] = 'test-secret-test-secret-test-secret-123';
  session.current = { ok: true, decodedToken: { uid: 'admin-1', email: 'admin@example.com' } };
}

export const REPO_ROOT = ROOT;
