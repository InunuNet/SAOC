/**
 * Door plan route acceptance rows for F5 (contract A8), written by the test author, not the dev.
 * Source: .agent/memory/project/specs/offline-door-checkin/goldens/route-behaviour.md, sections
 * "POST /api/admin/door/offline-batch (F5)" (B1-B11) and "POST /api/admin/checkin changes (F5)" (C1-C3).
 *
 * Pattern: the REAL route, door-offline and check-in source is transpiled in memory and run in one vm
 * context with only named modules loadable. Firestore is a fake with optimistic transactions (read
 * versions are validated at commit and the body is retried on conflict, as the Admin SDK does), a
 * rule that every read precedes the first write, and a refusal of `undefined` field values. The
 * session, capability gate, Sanity and the testing switch are stubs. No server, network, build or
 * browser. Run: pnpm exec tsx --test lib/door-offline/offline-batch-routes.test.ts
 *
 * D1 (a scan that failed online then queued under the same event id), D3 (rate limit) and D4
 * (chunked oversized body) rows were red against 201645d1 and are green from 287c147e.
 */
import assert from 'node:assert/strict';
import { createHmac, pbkdf2Sync, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(__dirname, '../..');

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'expected an object');
  return Object.fromEntries(Object.entries(value));
}

function arr(value: unknown): unknown[] {
  assert.ok(Array.isArray(value), 'expected an array');
  return [...value];
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

const WINDOW = { startDate: new Date('2027-09-22T22:00:00.000Z'), endDate: new Date('2027-09-26T21:59:59.000Z') };
const THU = '2027-09-23';
const FRI = '2027-09-24';
const SAT = '2027-09-25';
const SUN = '2027-09-26';
const SHOW_ID = 'nationalShow';
const REF = 'SAOC-2027-ABCDEFGHJKMN';
const TEST_REF = 'TEST-2027-ABCDEFGHJKMN';
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_C = 'c'.repeat(64);
const KEY_T = 'd'.repeat(64);
// The reference behind each key the rows seed (a key not listed belongs to REF).
const REF_OF_KEY: Record<string, string> = { [KEY_B]: 'SAOC-2027-BBBBBBBBBBBB', [KEY_C]: 'SAOC-2027-CCCCCCCCCCCC', [KEY_T]: TEST_REF };
const NOW_FRI = '2027-09-24T12:00:00.000Z';
const BATCH_URL = 'http://fixture.invalid/api/admin/door/offline-batch';
const ONLINE_URL = 'http://fixture.invalid/api/admin/checkin';

const TRAITS = [
  { slug: 'vip', requiresDaySelection: false, excludedDays: [FRI, SAT, SUN] },
  { slug: 'weekend-pass', requiresDaySelection: false, excludedDays: [THU] },
  { slug: 'day-visitor', requiresDaySelection: true, excludedDays: [THU] },
];

// Verification inputs. The oracle below is written from the rulings (door-key.ts and list-stamp.ts
// headers), with node:crypto, not by calling the code under test.
const SALT_HEX = '0f'.repeat(16);
const ITERATIONS = 1000;
const STAMP_KEY = '5a'.repeat(32);
const OTHER_STAMP_KEY = 'a5'.repeat(32);

/** PBKDF2-HMAC-SHA256(ref, salt, iterations, 64 bytes): bytes 32-63 are the scan key. */
function scanKeyOf(reference: string, salt = SALT_HEX, iterations = ITERATIONS): Buffer {
  return pbkdf2Sync(reference, Buffer.from(salt, 'hex'), iterations, 64, 'sha256').subarray(32);
}

function proofOf(reference: string, eventId: string, k: string, salt = SALT_HEX): string {
  return createHmac('sha256', scanKeyOf(reference, salt)).update(`door-scan/v1|${eventId}|${k}`).digest('hex');
}

function stampOf(iso: string, showId = SHOW_ID, key = STAMP_KEY): string {
  const ms = new Date(iso).getTime();
  return `v1.${ms}.${createHmac('sha256', Buffer.from(key, 'hex')).update(`door-list/v1|${showId}|${ms}`).digest('hex')}`;
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

// ---------------------------------------------------------------------------------------------
// Fake Firestore: optimistic transactions, reads-before-writes, no undefined, version per document
// ---------------------------------------------------------------------------------------------

const SERVER_TS = Object.freeze({ sentinel: 'serverTimestamp' });

class FakeTs {
  constructor(readonly date: Date) {}
  get seconds(): number {
    return Math.floor(this.date.getTime() / 1000);
  }
  toDate(): Date {
    return new Date(this.date.getTime());
  }
}

function iso(value: unknown): string {
  if (value instanceof FakeTs) return value.date.toISOString();
  if (value instanceof Date) return value.toISOString();
  throw new Error(`not an instant: ${String(value)}`);
}

function cloneValue(value: unknown, serverNow: Date | null, where: string): unknown {
  if (value === undefined) throw new Error(`Cannot use "undefined" as a Firestore value (found at ${where})`);
  if (value === SERVER_TS) return serverNow ? new FakeTs(serverNow) : SERVER_TS;
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') throw new Error(`Cannot store a function (found at ${where})`);
    return value;
  }
  if (value instanceof FakeTs) return value;
  if (Object.prototype.toString.call(value) === '[object Date]') return new FakeTs(new Date((value as Date).getTime())); // tag checked: a Date from the sandbox realm
  if (Array.isArray(value)) return value.map((entry, index) => cloneValue(entry, serverNow, `${where}[${index}]`));
  const out: Rec = {};
  for (const [key, entry] of Object.entries(value)) out[key] = cloneValue(entry, serverNow, `${where}.${key}`);
  return out;
}

function deepHasUndefined(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object' || value instanceof FakeTs) return false;
  return Object.values(value).some(deepHasUndefined);
}

interface StoredDoc {
  data: Rec;
  version: number;
}

interface WriteRecord {
  op: 'update' | 'create';
  path: string;
  data: Rec;
}

interface TxRecord {
  txIndex: number;
  attempts: number;
  readPaths: string[];
  writes: WriteRecord[];
  committed: boolean;
}

class DocRef {
  constructor(readonly db: FakeDb, readonly collection: string, readonly id: string) {}
  get path(): string {
    return `${this.collection}/${this.id}`;
  }
  /** Non-transactional read, as loadDoorVerifiers uses for doorConfig and doorStampKeys. */
  async get(): Promise<Rec> {
    this.db.calls++;
    this.db.plainReads.push(this.path);
    if (this.db.failPlainReads) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
    const stored = this.db.docsOf(this.collection).get(this.id);
    return { id: this.id, exists: stored !== undefined, data: () => (stored ? rec(cloneValue(stored.data, null, this.path)) : undefined) };
  }
  /** Non-transactional create, as lib/door-offline/attempt-store.ts uses: fails when the id exists. */
  async create(data: Rec): Promise<void> {
    this.db.calls++;
    if (this.db.failDirectCreate?.(this.collection)) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
    if (this.db.docsOf(this.collection).has(this.id)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
    const stored = rec(cloneValue(data, new Date(this.db.clock.now), this.path));
    this.db.docsOf(this.collection).set(this.id, { data: stored, version: 1 });
    this.db.directWrites.push({ op: 'create', path: this.path, data: stored });
  }
}

class Query {
  constructor(readonly db: FakeDb, readonly collection: string, readonly filters: Array<[string, unknown]> = [], readonly max = Infinity) {}
  where(field: string, op: string, value: unknown): Query {
    assert.equal(op, '==', 'the fake supports equality filters only');
    return new Query(this.db, this.collection, [...this.filters, [field, value]], this.max);
  }
  limit(n: number): Query {
    return new Query(this.db, this.collection, this.filters, n);
  }
  describe(): string {
    return `query:${this.collection}:${this.filters.map(([f, v]) => `${f}=${String(v)}`).join('&')}`;
  }
}

class CollectionRef {
  constructor(readonly db: FakeDb, readonly name: string) {}
  doc(id: string): DocRef {
    return new DocRef(this.db, this.name, id);
  }
  where(field: string, op: string, value: unknown): Query {
    return new Query(this.db, this.name).where(field, op, value);
  }
}

class FakeDb {
  readonly collections = new Map<string, Map<string, StoredDoc>>();
  readonly commits: TxRecord[] = [];
  readonly txLog: TxRecord[] = [];
  readonly directWrites: WriteRecord[] = [];
  readonly plainReads: string[] = [];
  failPlainReads = false;
  /** Makes a non-transactional create (an audit write outside the admitting transaction) fail. */
  failDirectCreate: ((collection: string) => boolean) | null = null;
  calls = 0;
  txCount = 0;
  failTx: ((txIndex: number) => boolean) | null = null;
  onBeforeCommit: ((attempt: number, txIndex: number) => void) | null = null;

  constructor(readonly clock: { now: number }) {}

  docsOf(collection: string): Map<string, StoredDoc> {
    let docs = this.collections.get(collection);
    if (!docs) {
      docs = new Map();
      this.collections.set(collection, docs);
    }
    return docs;
  }

  seed(collection: string, id: string, data: Rec): void {
    this.docsOf(collection).set(id, { data: rec(cloneValue(data, null, `${collection}/${id}`)), version: 1 });
  }

  /** A write that bypasses the route, for staging "something else committed in the meantime". */
  patch(collection: string, id: string, patch: Rec): void {
    const existing = this.docsOf(collection).get(id);
    assert.ok(existing, `patch of a missing document ${collection}/${id}`);
    this.docsOf(collection).set(id, { data: { ...existing.data, ...rec(cloneValue(patch, null, id)) }, version: existing.version + 1 });
  }

  get(collection: string, id: string): Rec | undefined {
    const stored = this.docsOf(collection).get(id);
    return stored ? rec(cloneValue(stored.data, null, id)) : undefined;
  }

  ids(collection: string): string[] {
    return [...this.docsOf(collection).keys()];
  }

  collection(name: string): CollectionRef {
    this.calls++;
    return new CollectionRef(this, name);
  }

  match(query: Query): Array<{ id: string; stored: StoredDoc }> {
    const hits: Array<{ id: string; stored: StoredDoc }> = [];
    for (const [id, stored] of this.docsOf(query.collection)) {
      if (query.filters.every(([field, value]) => stored.data[field] === value)) hits.push({ id, stored });
      if (hits.length >= query.max) break;
    }
    return hits;
  }

  private snapshotOf(collection: string, id: string, stored: StoredDoc | undefined): Rec {
    return {
      id,
      exists: stored !== undefined,
      ref: new DocRef(this, collection, id),
      data: () => (stored ? rec(cloneValue(stored.data, null, id)) : undefined),
    };
  }

  async runTransaction<T>(body: (tx: Rec) => Promise<T>): Promise<T> {
    this.calls++;
    const txIndex = ++this.txCount;
    const record: TxRecord = { txIndex, attempts: 0, readPaths: [], writes: [], committed: false };
    this.txLog.push(record);
    if (this.failTx?.(txIndex)) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
    for (let attempt = 1; attempt <= 5; attempt++) {
      record.attempts = attempt;
      record.readPaths.length = 0;
      record.writes.length = 0;
      const docReads = new Map<string, { collection: string; id: string; version: number }>();
      const queryReads: Array<{ query: Query; ids: string[] }> = [];
      let wrote = false;
      const tx = {
        get: async (target: unknown): Promise<Rec> => {
          if (wrote) throw new Error('Firestore transactions require all reads to be executed before all writes.');
          if (target instanceof DocRef) {
            const stored = this.docsOf(target.collection).get(target.id);
            docReads.set(target.path, { collection: target.collection, id: target.id, version: stored?.version ?? 0 });
            record.readPaths.push(`doc:${target.path}`);
            return this.snapshotOf(target.collection, target.id, stored);
          }
          assert.ok(target instanceof Query, 'transaction.get takes a document reference or a query');
          const hits = this.match(target);
          queryReads.push({ query: target, ids: hits.map((hit) => hit.id) });
          record.readPaths.push(target.describe());
          for (const hit of hits) docReads.set(`${target.collection}/${hit.id}`, { collection: target.collection, id: hit.id, version: hit.stored.version });
          return { empty: hits.length === 0, docs: hits.map((hit) => this.snapshotOf(target.collection, hit.id, hit.stored)) };
        },
        update: (ref: unknown, patch: unknown): void => {
          assert.ok(ref instanceof DocRef);
          wrote = true;
          record.writes.push({ op: 'update', path: ref.path, data: rec(cloneValue(patch, null, ref.path)) });
        },
        create: (ref: unknown, data: unknown): void => {
          assert.ok(ref instanceof DocRef);
          wrote = true;
          record.writes.push({ op: 'create', path: ref.path, data: rec(cloneValue(data, null, ref.path)) });
        },
      };
      const result = await body(tx);
      this.onBeforeCommit?.(attempt, txIndex);
      const stale =
        [...docReads.values()].some((read) => (this.docsOf(read.collection).get(read.id)?.version ?? 0) !== read.version) ||
        queryReads.some((read) => this.match(read.query).map((hit) => hit.id).join(',') !== read.ids.join(','));
      if (stale) continue;
      const serverNow = new Date(this.clock.now);
      const resolved = record.writes.map((write) => ({ ...write, data: rec(cloneValue(write.data, serverNow, write.path)) }));
      for (const write of resolved) {
        const [collection, id] = write.path.split('/');
        const exists = this.docsOf(collection).has(id);
        if (write.op === 'create' && exists) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
        if (write.op === 'update' && !exists) throw Object.assign(new Error('NOT_FOUND'), { code: 5 });
      }
      for (const write of resolved) {
        const [collection, id] = write.path.split('/');
        const existing = this.docsOf(collection).get(id);
        this.docsOf(collection).set(id, {
          data: write.op === 'create' ? write.data : { ...(existing?.data ?? {}), ...write.data },
          version: (existing?.version ?? 0) + 1,
        });
      }
      record.writes.splice(0, record.writes.length, ...resolved);
      record.committed = true;
      // `commits` lists transactions that wrote something; a read-only commit (a duplicate-upload) is in txLog only.
      if (resolved.length > 0) this.commits.push({ ...record, writes: [...resolved], readPaths: [...record.readPaths] });
      return result;
    }
    throw new Error('transaction aborted: too much contention');
  }
}

// ---------------------------------------------------------------------------------------------
// The world: one vm context over the real source, with a settable clock
// ---------------------------------------------------------------------------------------------

type Session = { ok: true; decodedToken: { uid: string } } | { ok: false; reason: string };

interface State {
  session: Session;
  hasCapability: boolean;
  capabilityAsked: string[];
  unauthAudits: string[];
  testing: unknown;
  testingReads: string[];
  traits: unknown[];
  traitsFail: boolean;
  traitsFetches: number;
}

const REAL = new Set([
  'app/api/admin/door/offline-batch/route.ts', 'app/api/admin/checkin/route.ts',
  'lib/admin-json-body.ts', 'lib/admin-request-guard.ts', 'lib/site-hosts.ts',
  'lib/checkin-audit.ts', 'lib/checkin-context.ts', 'lib/checkin-day-policy.ts', 'lib/show-days.ts',
  'lib/tickets-constants.ts', 'lib/booking-ref.ts', 'lib/booking-ref-normalize.ts', 'lib/deploy-env.ts', 'lib/checkin-testing/env.ts', 'lib/fixture-route-guard.ts', 'lib/request-deploy-env.ts',
  'lib/checkin-test-ticket-guard.ts', 'lib/checkin.ts',
  'lib/checkin-testing/env.ts', 'lib/checkin-testing/request.ts', 'lib/checkin-testing/switch.ts',
  'lib/checkin-testing/test-admission.ts', 'lib/checkin-testing/purge-select.ts',
  'lib/checkin-testing/test-audit.ts', 'lib/checkin-testing/test-checkin.ts',
  'lib/door-offline/admit-write.ts', 'lib/door-offline/attempt-store.ts', 'lib/door-offline/batch-parse.ts',
  'lib/door-offline/batch-process.ts', 'lib/door-offline/offline-audit.ts', 'lib/door-offline/reconcile.ts',
  'lib/door-offline/reconcile-test.ts', 'lib/door-offline/decided-outcome.ts',
  'lib/door-offline/door-key.ts', 'lib/door-offline/list-stamp.ts', 'lib/door-offline/event-binding.ts',
  'lib/newsletter-rate-limit.ts', 'lib/newsletter-rate-store.ts', 'lib/resend-rate-limit.ts', 'lib/request-guards.ts',
]);

const transpiled = new Map<string, string>();

function transpile(relative: string): string {
  const hit = transpiled.get(relative);
  if (hit) return hit;
  const source = readFileSync(path.join(root, relative), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  transpiled.set(relative, code);
  return code;
}

function makeDateClass(clock: { now: number }): DateConstructor {
  // The sandbox clock is fixed: `new Date()` and `Date.now()` read it. Dates built outside the
  // sandbox still satisfy `instanceof Date` inside it.
  class SandboxDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(clock.now);
      else super(args[0] as number); // every call site passes one value; widened here only for the spread
    }
    static now(): number {
      return clock.now;
    }
    static [Symbol.hasInstance](value: unknown): boolean {
      return value instanceof Date;
    }
  }
  return SandboxDate as unknown as DateConstructor; // the subclass keeps the full Date surface
}

interface WorldOptions {
  now?: string;
  traits?: unknown[];
  testing?: unknown;
  /** No doorConfig or doorStampKeys document, as before the first manifest call. */
  noVerifiers?: boolean;
}

interface World {
  db: FakeDb;
  state: State;
  clock: { now: number };
  setNow(value: string): void;
  batch(body: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Rec; response: Response }>;
  online(body: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Rec; response: Response }>;
  rawBatch(request: Request): Promise<{ status: number; body: Rec; response: Response }>;
  rawOnline(request: Request): Promise<{ status: number; body: Rec; response: Response }>;
}

function makeWorld(options: WorldOptions = {}): World {
  const clock = { now: new Date(options.now ?? NOW_FRI).getTime() };
  const db = new FakeDb(clock);
  if (!options.noVerifiers) {
    db.seed('doorConfig', SHOW_ID, { salt: SALT_HEX, iterations: ITERATIONS });
    db.seed('doorStampKeys', SHOW_ID, { key: STAMP_KEY });
  }
  const state: State = {
    session: { ok: true, decodedToken: { uid: 'uploader-uid' } },
    hasCapability: true,
    capabilityAsked: [],
    unauthAudits: [],
    testing: options.testing ?? null,
    testingReads: [],
    traits: options.traits ?? TRAITS,
    traitsFail: false,
    traitsFetches: 0,
  };
  let autoId = 0;
  const nodeRequire = require;
  const nothing = () => undefined;
  const context = vm.createContext({
    Date: makeDateClass(clock),
    URL,
    TextDecoder,
    TextEncoder,
    // door-key.ts reads globalThis.crypto.subtle; host typed arrays so WebCrypto accepts them.
    crypto: webcrypto,
    Buffer,
    Uint8Array,
    ArrayBuffer,
    console: { log: nothing, info: nothing, warn: nothing, error: nothing },
    process: { env: { NODE_ENV: 'test', K_SERVICE: 'hosted-harness' } },
  });

  const repoStubs: Record<string, () => Rec> = {
    'lib/firebase-admin.ts': () => ({ initAdmin: () => ({}) }),
    'lib/admin-auth.ts': () => ({ getAdminSession: async () => state.session }),
    'lib/admin-capability-gate.ts': () => ({
      adminHasCapability: async (_token: unknown, capability: string) => {
        state.capabilityAsked.push(capability);
        return state.hasCapability;
      },
    }),
    'lib/admin-roles.ts': () => ({ ROLE_TO_CAPABILITIES: {} }),
    'lib/checkin-audit-store.ts': () => ({
      createFirestoreCheckinAttemptsStore: () => ({
        addCheckinAttempt: async (record: Rec) => {
          const id = `auto-${++autoId}`;
          await db.collection('checkinAttempts').doc(id).create(record);
          return { id };
        },
      }),
    }),
    'lib/checkin-unauth-audit.ts': () => ({
      auditNotAuthorizedAttempt: async (input: Rec) => {
        state.unauthAudits.push(String(input['error']));
        return true;
      },
    }),
    'lib/checkin-testing/resolve.ts': () => ({
      getCheckinTestingState: async (env: string) => {
        state.testingReads.push(env);
        return state.testing;
      },
    }),
    'lib/show-window-lookup.ts': () => ({ resolveShowWindowLookupStrict: async () => () => WINDOW }),
    'sanity/lib/client.ts': () => ({
      client: {
        fetch: async () => {
          state.traitsFetches++;
          if (state.traitsFail) throw new Error('traits unavailable');
          return state.traits;
        },
      },
    }),
    'sanity/queries.ts': () => ({ ticketTypeScheduleTraitsQuery: 'ticketTypeScheduleTraitsQuery' }),
  };
  const npmStubs: Record<string, Rec> = {
    'firebase-admin/firestore': {
      getFirestore: () => db,
      FieldValue: { serverTimestamp: () => SERVER_TS },
      Timestamp: { fromDate: (date: Date) => new FakeTs(date), now: () => new FakeTs(new Date(clock.now)) },
    },
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    'next/headers': { headers: async () => { throw new Error('no request scope'); } },
    'node:crypto': nodeRequire('node:crypto'),
  };

  const cache = new Map<string, Rec>();
  function load(relative: string): Rec {
    const stub = repoStubs[relative];
    if (stub) {
      const hit = cache.get(relative);
      if (hit) return hit;
      const made = stub();
      cache.set(relative, made);
      return made;
    }
    assert.ok(REAL.has(relative), `Unapproved module: ${relative}`);
    const hit = cache.get(relative);
    if (hit) return hit;
    const loaded = { exports: {} as Rec };
    cache.set(relative, loaded.exports);
    const wrapper: unknown = vm.runInContext(`(function (exports, require, module) {${transpile(relative)}\n})`, context, { filename: relative, timeout: 5000 });
    assert.equal(typeof wrapper, 'function');
    const resolve = (name: string): unknown => {
      if (Object.hasOwn(npmStubs, name)) return npmStubs[name];
      assert.ok(name.startsWith('@/') || name.startsWith('./') || name.startsWith('../'), `Unapproved package: ${name}`);
      let target = name.startsWith('@/') ? name.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!/\.tsx?$/.test(target)) target += '.ts';
      return load(target);
    };
    (wrapper as (e: Rec, r: typeof resolve, m: { exports: Rec }) => void)(loaded.exports, resolve, loaded); // typeof checked above
    cache.set(relative, loaded.exports);
    return loaded.exports;
  }

  function postOf(relative: string): (request: Request) => Promise<Response> {
    const fn = load(relative)['POST'];
    assert.equal(typeof fn, 'function');
    return fn as (request: Request) => Promise<Response>; // typeof checked above
  }

  const send = async (route: string, request: Request) => {
    const response = await postOf(route)(request);
    return { status: response.status, body: rec(await response.clone().json()), response };
  };
  const jsonRequest = (url: string, body: unknown, headers: Record<string, string>): Request =>
    new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-host': 'saoc.co.za', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

  return {
    db,
    state,
    clock,
    setNow: (value) => { clock.now = new Date(value).getTime(); },
    batch: (body, headers = {}) => send('app/api/admin/door/offline-batch/route.ts', jsonRequest(BATCH_URL, body, headers)),
    online: (body, headers = {}) => send('app/api/admin/checkin/route.ts', jsonRequest(ONLINE_URL, body, headers)),
    rawBatch: (request) => send('app/api/admin/door/offline-batch/route.ts', request),
    rawOnline: (request) => send('app/api/admin/checkin/route.ts', request),
  };
}

// ---------------------------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------------------------

interface WireEvent extends Rec {
  eventId: string;
  outcome: string;
  k: string;
  day: string | null;
  deviceScannedAt: string;
  clockOffsetMs: number;
  scannedByUid: string;
  listStamp: unknown;
  scanProof: unknown;
}

interface EvOptions extends Partial<WireEvent> {
  /** The server time the phone's list was stamped with (signed by the real show key). */
  stampAt?: string;
  /** The booking reference the phone's proof is computed from; default is the ticket behind `k`. */
  proofRef?: string;
}

function ev(over: EvOptions = {}): WireEvent {
  const { stampAt = '2027-09-24T06:00:00.000Z', proofRef, ...wire } = over;
  const base = {
    eventId: uuid(1),
    outcome: 'admit',
    k: KEY_A,
    day: FRI,
    deviceScannedAt: '2027-09-24T08:00:00.000Z',
    clockOffsetMs: 0,
    scannedByUid: 'door-staff-claim',
    ...wire,
  };
  const reference = proofRef ?? REF_OF_KEY[base.k] ?? REF;
  return { listStamp: stampOf(stampAt), scanProof: proofOf(reference, base.eventId, base.k), ...base };
}

const batchOf = (events: unknown[], deviceId = 'phone-A'): Rec => ({ deviceId, events });

function seedTicket(world: World, id = 't1', over: Rec = {}): void {
  world.db.seed('tickets', id, {
    bookingRef: REF,
    showId: SHOW_ID,
    doorKey: KEY_A,
    orderId: 'order-1',
    ticketType: 'weekend-pass',
    status: 'paid',
    chosenDay: null,
    checkIns: null,
    checkedInAt: null,
    issuedInTestMode: false,
    attendeeName: 'Guest Person',
    attendeeEmail: 'guest.person@example.invalid',
    amount: 45000,
    m_payment_id: 'mp-secret-1',
    pf_payment_id: 'pf-secret-1',
    purchasedAt: new FakeTs(new Date('2027-01-01T00:00:00Z')),
    ...over,
  });
}

function seedTestTicket(world: World, over: Rec = {}): void {
  world.db.seed('doorTestTickets', 'tt1', {
    bookingRef: TEST_REF,
    env: 'beta',
    doorKey: KEY_T,
    ticketType: 'weekend-pass',
    status: 'paid',
    chosenDay: null,
    checkIns: null,
    checkedInAt: null,
    attendeeName: 'Test Person',
    ...over,
  });
}

const conflicts = (body: Rec): unknown[] => arr(body['results']).map((entry) => rec(entry)['conflict']);
const results = (body: Rec): Array<[boolean, unknown]> => arr(body['results']).map((entry) => [rec(entry)['recorded'] === true, rec(entry)['conflict']]);

const TESTING_JUNE = { on: true, startedAt: new Date('2027-06-10T09:00:00.000Z'), endsAt: new Date('2027-06-11T09:00:00.000Z') };

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

describe('F5 offline upload: gates and request shape', () => {
  const STATES: Array<[string, (w: World) => void, Record<string, string>, number]> = [
    ['no session', (w) => { w.state.session = { ok: false, reason: 'no-session' }; }, {}, 401],
    ['expired or invalid session cookie', (w) => { w.state.session = { ok: false, reason: 'invalid-session' }; }, {}, 401],
    ['no admin claim', (w) => { w.state.session = { ok: false, reason: 'no-claim' }; }, {}, 403],
    ['email unverified', (w) => { w.state.session = { ok: false, reason: 'email-unverified' }; }, {}, 403],
    ['not on the allowlist', (w) => { w.state.session = { ok: false, reason: 'not-allowlisted' }; }, {}, 403],
    ['signed in without scan-checkin', (w) => { w.state.hasCapability = false; }, {}, 403],
    ['cross-site request', () => undefined, { 'sec-fetch-site': 'cross-site' }, 403],
  ];

  for (const [name, arrange, headers, status] of STATES) {
    test(`B1/AP1 parity: ${name} gets the same refusal from the batch route and the online route, with nothing read`, async () => {
      const outcomes: Array<{ status: number; body: Rec; audits: string[]; db: number; sanity: number; testing: number }> = [];
      for (const route of ['batch', 'online'] as const) {
        const world = makeWorld();
        seedTicket(world);
        arrange(world);
        const response = route === 'batch'
          ? await world.batch(batchOf([ev()]), headers)
          : await world.online({ bookingRef: REF }, headers);
        outcomes.push({ status: response.status, body: response.body, audits: world.state.unauthAudits, db: world.db.calls, sanity: world.state.traitsFetches, testing: world.state.testingReads.length });
      }
      assert.equal(outcomes[0]?.status, status);
      assert.deepEqual(outcomes[0], outcomes[1], 'the batch route must answer exactly as the online route does');
      assert.equal(outcomes[0]?.db, 0, 'no Firestore call before the gates pass');
      assert.equal(outcomes[0]?.sanity, 0);
      assert.equal(outcomes[0]?.testing, 0);
    });
  }

  test('B1: an unauthenticated upload is a 401 not-authorized, audited once, nothing written', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.state.session = { ok: false, reason: 'no-session' };
    const { status, body } = await world.batch(batchOf([ev()]));
    assert.equal(status, 401);
    assert.deepEqual(body, { success: false, code: 'not-authorized', error: 'Unauthorized' });
    assert.deepEqual(world.state.unauthAudits, ['Unauthorized']);
    assert.equal(world.db.commits.length, 0);
  });

  test('AP1: both routes ask the same capability, scan-checkin', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.batch(batchOf([ev()]));
    await world.online({ bookingRef: REF });
    assert.deepEqual(world.state.capabilityAsked, ['scan-checkin', 'scan-checkin']);
  });

  test('B8 (session at upload): a valid batch from an expired session is refused whole, even for events the phone could trust offline', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.state.session = { ok: false, reason: 'invalid-session' };
    const { status } = await world.batch(batchOf([ev({ stampAt: '2027-09-24T11:00:00.000Z', deviceScannedAt: '2027-09-24T11:30:00.000Z' })]));
    assert.equal(status, 401);
    assert.equal(world.db.commits.length, 0);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('B2: 201 events are refused 400 and nothing is read or written', async () => {
    const world = makeWorld();
    seedTicket(world);
    const events = Array.from({ length: 201 }, (_, index) => ev({ eventId: uuid(index + 1) }));
    const { status, body } = await world.batch(batchOf(events));
    assert.equal(status, 400);
    assert.deepEqual(body, { error: 'Invalid request body.' });
    assert.equal(world.db.calls, 0);
    assert.equal(world.state.traitsFetches, 0);
  });

  test('B2: exactly 200 events are accepted, each in its own transaction', async () => {
    const world = makeWorld();
    const events = Array.from({ length: 200 }, (_, index) => ev({ eventId: uuid(index + 1), k: 'e'.repeat(64) }));
    const { status, body } = await world.batch(batchOf(events));
    assert.equal(status, 200);
    assert.equal(arr(body['results']).length, 200);
    assert.equal(world.db.txCount, 200);
  });

  test('a body declared over 256 KB is refused 400 before anything is read', async () => {
    const world = makeWorld();
    seedTicket(world);
    const request = new Request(BATCH_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-host': 'saoc.co.za', 'content-length': String(300 * 1024) }, body: JSON.stringify(batchOf([ev()])) });
    const { status } = await world.rawBatch(request);
    assert.equal(status, 400);
    assert.equal(world.db.calls, 0);
    assert.equal(world.state.traitsFetches, 0);
  });

  test('D4: a body over 256 KB with no Content-Length header (chunked) is refused 400 and applies nothing', async () => {
    const world = makeWorld();
    seedTicket(world);
    const bytes = new TextEncoder().encode(JSON.stringify({ ...batchOf([ev()]), padding: 'x'.repeat(300 * 1024) }));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 16384) controller.enqueue(bytes.slice(at, at + 16384));
        controller.close();
      },
    });
    const request = new Request(BATCH_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-host': 'saoc.co.za' }, body: stream, duplex: 'half' } as RequestInit); // duplex is required by Node for a streamed body and is missing from the DOM RequestInit type
    assert.equal(request.headers.get('content-length'), null);
    const { status } = await world.rawBatch(request);
    assert.equal(status, 400);
    assert.equal(world.db.commits.length, 0);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('D3: the 31st upload by one account inside 10 minutes is a 429 with Retry-After and reads nothing; the 30th is served', async () => {
    const world = makeWorld();
    for (let n = 1; n <= 30; n++) assert.equal((await world.batch(batchOf([]))).status, 200, `upload ${n}`);
    const callsBefore = world.db.calls;
    const fetchesBefore = world.state.traitsFetches;
    const limited = await world.batch(batchOf([ev()]));
    assert.equal(limited.status, 429);
    assert.equal(limited.body['code'], 'rate-limited');
    assert.ok(Number(limited.response.headers.get('retry-after')) > 0);
    assert.equal(world.db.calls, callsBefore);
    assert.equal(world.state.traitsFetches, fetchesBefore);
  });

  test('D3: the allowance is per account and returns after the window', async () => {
    const world = makeWorld();
    for (let n = 1; n <= 31; n++) await world.batch(batchOf([]));
    world.state.session = { ok: true, decodedToken: { uid: 'other-uid' } };
    assert.equal((await world.batch(batchOf([]))).status, 200, 'a different account is not limited');
    world.state.session = { ok: true, decodedToken: { uid: 'uploader-uid' } };
    world.setNow('2027-09-24T12:11:00.000Z');
    assert.equal((await world.batch(batchOf([]))).status, 200, 'served again after 10 minutes');
  });

  test('D3: requests refused at the gates do not consume the allowance', async () => {
    const world = makeWorld();
    world.state.hasCapability = false;
    for (let n = 1; n <= 40; n++) assert.equal((await world.batch(batchOf([]))).status, 403);
    world.state.hasCapability = true;
    assert.equal((await world.batch(batchOf([]))).status, 200);
  });

  test('an empty batch is a 200 with no results and no transaction', async () => {
    const world = makeWorld();
    const { status, body } = await world.batch(batchOf([]));
    assert.equal(status, 200);
    assert.deepEqual(body['results'], []);
    assert.equal(world.db.txCount, 0);
    assert.equal(typeof body['serverNow'], 'string');
  });

  const MALFORMED: Array<[string, unknown]> = [
    ['not JSON', '{nope'],
    ['a JSON array', []],
    ['no deviceId', { events: [ev()] }],
    ['a deviceId with a space', batchOf([ev()], 'phone A')],
    ['events not an array', { deviceId: 'phone-A', events: 'x' }],
    ['an event that is not an object', batchOf([5])],
    ['a non-UUID eventId', batchOf([ev({ eventId: 'not-a-uuid' })])],
    ['a 63-character door key', batchOf([ev({ k: 'a'.repeat(63) })])],
    ['an upper-case door key', batchOf([ev({ k: 'A'.repeat(64) })])],
    ['an unknown outcome', batchOf([ev({ outcome: 'approved' })])],
    ['a scan time without a Z', batchOf([ev({ deviceScannedAt: '2027-09-24T08:00:00' })])],
    ['a scan time that is not a date', batchOf([ev({ deviceScannedAt: '2027-13-45T99:00:00.000Z' })])],
    ['a clock offset beyond 24 hours', batchOf([ev({ clockOffsetMs: 24 * 3600 * 1000 + 1 })])],
    ['a clock offset that is not a number', { deviceId: 'phone-A', events: [{ ...ev(), clockOffsetMs: '0' }] }],
    ['a day that is not a date', batchOf([ev({ day: 'Friday' })])],
    ['an empty scannedByUid', batchOf([ev({ scannedByUid: '' })])],
    ['a 129-character scannedByUid', batchOf([ev({ scannedByUid: 'u'.repeat(129) })])],
    ['an event naming a different device', batchOf([ev({ deviceId: 'phone-B' })])],
  ];
  for (const [name, body] of MALFORMED) {
    test(`malformed batch (${name}) is refused 400 whole, nothing read or written`, async () => {
      const world = makeWorld();
      seedTicket(world);
      const { status, body: answer } = await world.batch(body);
      assert.equal(status, 400);
      assert.deepEqual(answer, { error: 'Invalid request body.' });
      assert.equal(world.db.calls, 0);
      assert.equal(world.db.commits.length, 0);
    });
  }

  test('a bad second event refuses the whole batch: the valid first event is not applied', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { status } = await world.batch(batchOf([ev(), ev({ eventId: 'nope' })]));
    assert.equal(status, 400);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    assert.equal(world.db.commits.length, 0);
  });

  test('503 when the check-in context cannot be read: nothing is read from Firestore or written', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.state.traitsFail = true;
    const { status, body } = await world.batch(batchOf([ev()]));
    assert.equal(status, 503);
    assert.equal(body['code'], 'unavailable');
    assert.equal(world.db.txCount, 0);
    assert.equal(world.db.commits.length, 0);
  });

  // interfaces.md: "A 5xx body's results acknowledge the events they name; the rest stay." A 503
  // with no results therefore acknowledges nothing: the phone keeps its whole queue and retries.
  for (const [label, headers] of [
    ['an unlisted host', { 'x-forwarded-host': 'evil.example' }],
    ['a forwarded beta host sent to the live host', { host: 'saoc.co.za', 'x-forwarded-host': 'beta.saoc.co.za' }],
  ] as const) {
    test(`ENV6: a batch from an unknown environment (${label}) answers 503, decides and writes nothing, acknowledges nothing`, async () => {
      const world = makeWorld();
      seedTicket(world);
      const { status, body } = await world.batch(batchOf([ev()]), { ...headers });
      assert.equal(status, 503);
      assert.equal(body['success'], false);
      assert.equal(body['code'], 'unavailable');
      assert.equal(Object.hasOwn(body, 'results'), false, 'no event is acknowledged, so the phone keeps all of them');
      assert.equal(world.db.txCount, 0);
      assert.equal(world.db.commits.length, 0);
      assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    });
  }
});

describe('F5 offline upload: applying an admission (B3, B10) and attribution', () => {
  test('B3: an admit event for a paid ticket applies the ticket and writes one offline-queued audit under the eventId', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { status, body, response } = await world.batch(batchOf([ev({ uploadedByUid: 'evil', syncedAt: '2000-01-01T00:00:00.000Z', source: 'online', outcome: 'admit' })]));
    assert.equal(status, 200);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(body['success'], true);
    assert.equal(body['serverNow'], NOW_FRI);
    assert.deepEqual(results(body), [[true, null]]);

    const ticket = world.db.get('tickets', 't1');
    assert.ok(ticket);
    assert.equal(ticket['status'], 'checked-in');
    assert.equal(iso(ticket['checkedInAt']), '2027-09-24T08:00:00.000Z');
    assert.deepEqual(Object.keys(rec(ticket['checkIns'])), [FRI]);
    assert.equal(iso(rec(ticket['checkIns'])[FRI]), '2027-09-24T08:00:00.000Z');
    assert.deepEqual(ticket['checkinEventIds'], { [FRI]: uuid(1) });
    assert.equal(iso(ticket['doorUpdatedAt']), NOW_FRI, 'doorUpdatedAt is the server time of the commit');

    assert.deepEqual(world.db.ids('checkinAttempts'), [uuid(1)]);
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.ok(audit);
    assert.equal(audit['source'], 'offline-queued');
    assert.equal(audit['outcome'], 'admit');
    assert.equal(audit['refusalReason'], null);
    assert.equal(audit['conflict'], null);
    assert.equal(audit['bookingRef'], REF);
    assert.equal(audit['showId'], SHOW_ID);
    assert.equal(audit['orderId'], 'order-1');
    assert.equal(audit['deviceId'], 'phone-A');
    assert.equal(audit['doorKey'], KEY_A);
    assert.equal(audit['clockSuspect'], false);
    assert.equal(audit['eventId'], uuid(1));
  });

  test('attribution: uploadedByUid is the session, scannedByUid the claim, scannedAt the corrected claimed time, syncedAt the server receive time; body fields cannot override them', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-24T07:00:00.000Z', clockOffsetMs: 3600000, uploadedByUid: 'evil', syncedAt: '2000-01-01T00:00:00.000Z', source: 'online' })]));
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.ok(audit);
    assert.equal(audit['uploadedByUid'], 'uploader-uid');
    assert.equal(audit['scannedByUid'], 'door-staff-claim');
    assert.equal(audit['uidMismatch'], true, 'claimed scanner differs from the uploader session: flagged, not trusted silently');
    assert.equal(iso(audit['deviceScannedAt']), '2027-09-24T07:00:00.000Z', 'the phone claim is kept verbatim');
    assert.equal(iso(audit['scannedAt']), '2027-09-24T08:00:00.000Z', 'phone time plus the measured offset');
    assert.equal(iso(audit['effectiveScannedAt']), '2027-09-24T08:00:00.000Z');
    assert.equal(iso(audit['syncedAt']), NOW_FRI);
    assert.equal(audit['source'], 'offline-queued');
    assert.deepEqual(Object.keys(audit).sort(), [
      'bookingRef', 'clockSuspect', 'conflict', 'deviceId', 'deviceScannedAt', 'doorKey', 'effectiveScannedAt', 'eventId',
      'orderId', 'outcome', 'refusalReason', 'scannedAt', 'scannedByUid', 'showId', 'source', 'syncedAt', 'uidMismatch', 'uploadedByUid',
    ], 'only the contracted fields reach the audit; nothing a phone adds is kept');
  });

  test('B10: one result per event in request order, and a conflicted batch is still a 200', async () => {
    const world = makeWorld();
    seedTicket(world, 't1');
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB', status: 'refunded' });
    const events = [
      ev({ eventId: uuid(3), k: KEY_C }),
      ev({ eventId: uuid(2), k: KEY_B }),
      ev({ eventId: uuid(1), k: KEY_A }),
    ];
    const { status, body } = await world.batch(batchOf(events));
    assert.equal(status, 200);
    assert.deepEqual(arr(body['results']).map((entry) => rec(entry)['eventId']), [uuid(3), uuid(2), uuid(1)]);
    assert.deepEqual(results(body), [[true, 'unknown-at-sync'], [true, 'void-at-sync'], [true, null]]);
  });

  test('the batch response carries no attendee name, email, order or payment id', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { response } = await world.batch(batchOf([ev()]));
    const text = await response.text();
    for (const secret of ['Guest Person', 'guest.person', 'order-1', 'mp-secret-1', 'pf-secret-1', REF]) {
      assert.equal(text.includes(secret), false, `response leaked ${secret}`);
    }
  });

  test('one transaction per event: ticket update and audit create share one commit, in request order', async () => {
    const world = makeWorld();
    seedTicket(world, 't1');
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A }), ev({ eventId: uuid(2), k: KEY_B }), ev({ eventId: uuid(3), k: KEY_C })]));
    assert.equal(world.db.txCount, 3);
    assert.equal(world.db.commits.length, 3);
    assert.deepEqual(world.db.commits[0]?.writes.map((w) => `${w.op}:${w.path}`), ['update:tickets/t1', `create:doorEventBindings/${uuid(1)}`, `create:checkinAttempts/${uuid(1)}`]);
    assert.deepEqual(world.db.commits[1]?.writes.map((w) => `${w.op}:${w.path}`), ['update:tickets/t2', `create:doorEventBindings/${uuid(2)}`, `create:checkinAttempts/${uuid(2)}`]);
    assert.deepEqual(world.db.commits[2]?.writes.map((w) => `${w.op}:${w.path}`), [`create:checkinAttempts/${uuid(3)}`], 'an unknown key is audited without a ticket write');
    for (const commit of world.db.commits) assert.equal(commit.attempts, 1);
  });

  test('no document or write payload from any outcome carries an undefined own-property', async () => {
    const world = makeWorld();
    seedTicket(world, 't1');
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB', voidedAt: new FakeTs(new Date('2027-09-24T07:00:00Z')) });
    seedTestTicket(world);
    await world.batch(batchOf([
      ev({ eventId: uuid(1), k: KEY_A }),
      ev({ eventId: uuid(2), k: KEY_B }),
      ev({ eventId: uuid(3), k: KEY_C }),
      ev({ eventId: uuid(4), outcome: 'not-on-device', k: KEY_C, day: null }),
      ev({ eventId: uuid(5), k: KEY_T }),
    ]));
    assert.equal(world.db.commits.length, 5, 'every outcome committed (the fake refuses undefined values outright)');
    for (const commit of world.db.commits) for (const write of commit.writes) assert.equal(deepHasUndefined(write.data), false, write.path);
    for (const collection of world.db.collections.keys()) for (const id of world.db.ids(collection)) assert.equal(deepHasUndefined(world.db.get(collection, id)), false, `${collection}/${id}`);
  });

  test('a duplicate admit event id in one batch applies once; the second is already-applied (B4, same-ticket binding)', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev(), ev()]));
    assert.deepEqual(conflicts(body), [null, 'already-applied']);
    assert.equal(world.db.commits.length, 1, 'only the first event wrote anything');
  });
});

describe('F5 offline upload: idempotency (B4, B5)', () => {
  test('B4: the same batch uploaded twice writes nothing the second time', async () => {
    const world = makeWorld();
    seedTicket(world);
    const batch = batchOf([ev(), ev({ eventId: uuid(2), k: KEY_C })]);
    await world.batch(batch);
    const ticketAfterFirst = JSON.stringify(world.db.get('tickets', 't1'), (_k, v: unknown) => (v instanceof FakeTs ? v.date.toISOString() : v));
    const commitsAfterFirst = world.db.commits.length;
    const { status, body } = await world.batch(batch);
    assert.equal(status, 200);
    assert.deepEqual(conflicts(body), ['already-applied', 'duplicate-upload'], 'the admit is already-applied, the refusal a duplicate-upload');
    assert.equal(world.db.commits.length, commitsAfterFirst, 'no write at all on the replay');
    assert.equal(JSON.stringify(world.db.get('tickets', 't1'), (_k, v: unknown) => (v instanceof FakeTs ? v.date.toISOString() : v)), ticketAfterFirst);
    assert.deepEqual(world.db.ids('checkinAttempts').sort(), [uuid(1), uuid(2)]);
  });

  test('B4: a replayed event inside a later, larger batch is skipped while the new events apply', async () => {
    const world = makeWorld();
    seedTicket(world, 't1');
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A }), ev({ eventId: uuid(2), k: KEY_B })]));
    assert.deepEqual(conflicts(body), ['already-applied', null]);
    assert.equal(world.db.get('tickets', 't2')?.['status'], 'checked-in');
  });

  test('B4: an upper-case spelling of an uploaded eventId is the same event', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.batch(batchOf([ev()]));
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1).toUpperCase() })]));
    assert.deepEqual(conflicts(body), ['already-applied']);
    assert.equal(world.db.commits.length, 1);
  });

  test('B4: a replay is judged before the ticket is read, so a later void does not turn it into a new record', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.batch(batchOf([ev()]));
    world.db.patch('tickets', 't1', { voidedAt: new FakeTs(new Date('2027-09-24T13:00:00Z')) });
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(conflicts(body), ['already-applied']);
    assert.equal(world.db.get('checkinAttempts', uuid(1))?.['conflict'], null, 'the first record is never rewritten');
  });

  test('B5: an event the ticket already carries (audit write was lost) is already-applied: no ticket write, audit still recorded', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', {
      status: 'checked-in',
      checkedInAt: new FakeTs(new Date('2027-09-24T08:00:00Z')),
      checkIns: { [FRI]: new FakeTs(new Date('2027-09-24T08:00:00Z')) },
      checkinEventIds: { [FRI]: uuid(1) },
    });
    const before = JSON.stringify(world.db.get('tickets', 't1'), (_k, v: unknown) => (v instanceof FakeTs ? v.date.toISOString() : v));
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(results(body), [[true, 'already-applied']]);
    assert.equal(JSON.stringify(world.db.get('tickets', 't1'), (_k, v: unknown) => (v instanceof FakeTs ? v.date.toISOString() : v)), before);
    assert.equal(world.db.commits[0]?.writes.some((w) => w.path === 'tickets/t1'), false);
    assert.equal(world.db.get('checkinAttempts', uuid(1))?.['conflict'], 'already-applied');
  });

  test('B5/C1: an event admitted online under the same eventId is not applied again on upload', async () => {
    const world = makeWorld();
    seedTicket(world);
    const online = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(online.status, 200);
    const before = world.db.commits.length;
    world.setNow('2027-09-24T12:30:00.000Z');
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: NOW_FRI })]));
    assert.deepEqual(conflicts(body), ['already-applied']);
    assert.equal(world.db.commits.length, before);
  });
});

describe('F5 offline upload: reconciliation conflicts (B6, B7, B9, B8, B11)', () => {
  test('B6: two phones scan one ticket the same day: the first upload applies, the second is duplicate-admit and the first time stands', async () => {
    const world = makeWorld();
    seedTicket(world);
    const first = await world.batch(batchOf([ev({ eventId: uuid(1), deviceScannedAt: '2027-09-24T08:00:00.000Z' })], 'phone-A'));
    const second = await world.batch(batchOf([ev({ eventId: uuid(2), deviceScannedAt: '2027-09-24T08:05:00.000Z', scannedByUid: 'staff-B' })], 'phone-B'));
    assert.deepEqual(results(first.body), [[true, null]]);
    assert.deepEqual(results(second.body), [[true, 'duplicate-admit']]);
    const ticket = world.db.get('tickets', 't1');
    assert.ok(ticket);
    assert.equal(iso(ticket['checkedInAt']), '2027-09-24T08:00:00.000Z');
    assert.deepEqual(ticket['checkinEventIds'], { [FRI]: uuid(1) });
    assert.equal(world.db.commits[1]?.writes.some((w) => w.path === 'tickets/t1'), false, 'the loser writes no ticket');
    const audit = world.db.get('checkinAttempts', uuid(2));
    assert.equal(audit?.['conflict'], 'duplicate-admit');
    assert.equal(audit?.['deviceId'], 'phone-B');
    assert.equal(audit?.['scannedByUid'], 'staff-B');
  });

  test('B6: the same two scans inside ONE batch behave the same', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1) }), ev({ eventId: uuid(2), deviceScannedAt: '2027-09-24T08:01:00.000Z' })]));
    assert.deepEqual(results(body), [[true, null], [true, 'duplicate-admit']]);
  });

  test('B6: a weekend pass scanned on a second day is a new admission and keeps the first day', async () => {
    const world = makeWorld({ now: '2027-09-25T12:00:00.000Z' });
    seedTicket(world, 't1', {
      status: 'checked-in',
      checkedInAt: new FakeTs(new Date('2027-09-24T08:00:00Z')),
      checkIns: { [FRI]: new FakeTs(new Date('2027-09-24T08:00:00Z')) },
      checkinEventIds: { [FRI]: uuid(9) },
    });
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-25T08:00:00.000Z', stampAt: '2027-09-25T06:00:00.000Z' })]));
    assert.deepEqual(results(body), [[true, null]]);
    const ticket = world.db.get('tickets', 't1');
    assert.deepEqual(Object.keys(rec(ticket?.['checkIns'])).sort(), [FRI, SAT]);
    assert.equal(iso(ticket?.['checkedInAt']), '2027-09-24T08:00:00.000Z');
    assert.deepEqual(ticket?.['checkinEventIds'], { [FRI]: uuid(9), [SAT]: uuid(1) });
  });

  test('B7: a ticket voided since the phone list is void-at-sync, not applied, status unchanged', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { voidedAt: new FakeTs(new Date('2027-09-24T07:00:00Z')) });
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(results(body), [[true, 'void-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    assert.equal(world.db.commits[0]?.writes.some((w) => w.path === 'tickets/t1'), false);
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(audit?.['conflict'], 'void-at-sync');
    assert.equal(audit?.['outcome'], 'admit', 'the phone admitted; the conflict records what the server found');
  });

  for (const status of ['refunded', 'cancelled']) {
    test(`B7: a ${status} ticket is void-at-sync`, async () => {
      const world = makeWorld();
      seedTicket(world, 't1', { status });
      const { body } = await world.batch(batchOf([ev()]));
      assert.deepEqual(results(body), [[true, 'void-at-sync']]);
      assert.equal(world.db.get('tickets', 't1')?.['status'], status);
    });
  }

  test('an unknown key is unknown-at-sync and audited with null ticket facts', async () => {
    const world = makeWorld();
    const { body } = await world.batch(batchOf([ev({ k: KEY_C })]));
    assert.deepEqual(results(body), [[true, 'unknown-at-sync']]);
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(audit?.['bookingRef'], null);
    assert.equal(audit?.['showId'], null);
    assert.equal(audit?.['orderId'], null);
  });

  test('a ticket of another show is wrong-show-at-sync and is not applied', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { showId: 'otherShow' });
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(results(body), [[true, 'wrong-show-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('an unpaid (reserved) ticket is unpaid-at-sync and is not applied', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { status: 'reserved' });
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(results(body), [[true, 'unpaid-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'reserved');
  });

  test('invalid day: a VIP (Thursday only) scanned on a Friday is wrong_day-at-sync and is not applied', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { ticketType: 'vip' });
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(results(body), [[true, 'wrong_day-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('invalid day: a day visitor whose chosen day is not the scan day is wrong_day-at-sync', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { ticketType: 'day-visitor', chosenDay: SAT });
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(results(body), [[true, 'wrong_day-at-sync']]);
  });

  test('invalid day: a scan outside the show window is not_show_day-at-sync', async () => {
    const world = makeWorld({ now: '2027-09-20T12:00:00.000Z' });
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-20T08:00:00.000Z', stampAt: '2027-09-20T06:00:00.000Z' })]));
    assert.deepEqual(results(body), [[true, 'not_show_day-at-sync']]);
  });

  test('the server decides the day: a phone claiming a different `day` cannot move the admission', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.batch(batchOf([ev({ day: SUN })]));
    assert.deepEqual(Object.keys(rec(world.db.get('tickets', 't1')?.['checkIns'])), [FRI]);
  });

  test('real ticket issued in test mode at the live door is test-at-sync; at the beta door it applies', async () => {
    const live = makeWorld();
    seedTicket(live, 't1', { issuedInTestMode: true });
    assert.deepEqual(results((await live.batch(batchOf([ev()]))).body), [[true, 'test-at-sync']]);
    assert.equal(live.db.get('tickets', 't1')?.['status'], 'paid');

    // The door's mode is the request host's environment (doorIsLiveMode), not a global switch.
    const sandbox = makeWorld();
    seedTicket(sandbox, 't1', { issuedInTestMode: true });
    assert.deepEqual(results((await sandbox.batch(batchOf([ev()]), { 'x-forwarded-host': 'beta.saoc.co.za' })).body), [[true, null]]);
  });

  test('B9: an online admit committing between read and write makes the transaction retry and record duplicate-admit', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.onBeforeCommit = (attempt, txIndex) => {
      if (attempt === 1 && txIndex === 1) {
        world.db.patch('tickets', 't1', {
          status: 'checked-in',
          checkedInAt: new FakeTs(new Date('2027-09-24T07:00:00Z')),
          checkIns: { [FRI]: new FakeTs(new Date('2027-09-24T07:00:00Z')) },
          checkinEventIds: { [FRI]: 'online-event' },
        });
      }
    };
    const { body } = await world.batch(batchOf([ev()]));
    assert.deepEqual(results(body), [[true, 'duplicate-admit']]);
    assert.equal(world.db.txLog[0]?.attempts, 2, 'the body re-ran against committed state');
    const ticket = world.db.get('tickets', 't1');
    assert.equal(iso(ticket?.['checkedInAt']), '2027-09-24T07:00:00.000Z', 'the online admit is not overwritten');
    assert.deepEqual(ticket?.['checkinEventIds'], { [FRI]: 'online-event' });
    assert.equal(world.db.ids('checkinAttempts').length, 1);
  });

  test('B8: a refusal the phone made is audited only, outcome mapped, with no ticket read and no ticket write', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev({ outcome: 'not-on-device', day: null })]));
    assert.deepEqual(results(body), [[true, null]]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    const log = world.db.txLog[0];
    assert.equal(log?.readPaths.some((p) => p.includes('tickets')), false, 'no ticket lookup for a refusal');
    assert.deepEqual(log?.writes.map((w) => w.path), [`checkinAttempts/${uuid(1)}`]);
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(audit?.['outcome'], 'not-found');
    assert.equal(audit?.['refusalReason'], 'not-on-device');
    assert.equal(audit?.['conflict'], null);
    assert.equal(audit?.['source'], 'offline-queued');
  });

  for (const outcome of ['offline-expired', 'void', 'test_ticket', 'not_show_day', 'wrong_day', 'already-checked-in', 'unpaid']) {
    test(`B8: a phone refusal "${outcome}" is audited under its own name and touches no ticket`, async () => {
      const world = makeWorld();
      seedTicket(world);
      await world.batch(batchOf([ev({ outcome, day: null })]));
      const audit = world.db.get('checkinAttempts', uuid(1));
      assert.equal(audit?.['outcome'], outcome);
      assert.equal(audit?.['refusalReason'], outcome);
      assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
      assert.equal(world.db.txLog[0]?.readPaths.some((p) => p.includes('tickets')), false);
    });
  }

  test('B8: a refusal event replayed is a duplicate-upload and writes nothing', async () => {
    const world = makeWorld();
    await world.batch(batchOf([ev({ outcome: 'not-on-device', day: null })]));
    const { body } = await world.batch(batchOf([ev({ outcome: 'not-on-device', day: null })]));
    assert.deepEqual(results(body), [[false, 'duplicate-upload']]);
    assert.equal(world.db.commits.length, 1);
  });

  test('fault mid-batch: 500 infra-error with the results so far; the phone retries and only the unfinished events apply', async () => {
    const world = makeWorld();
    seedTicket(world, 't1');
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    seedTicket(world, 't3', { doorKey: KEY_C, bookingRef: 'SAOC-2027-CCCCCCCCCCCC' });
    const batch = batchOf([ev({ eventId: uuid(1), k: KEY_A }), ev({ eventId: uuid(2), k: KEY_B }), ev({ eventId: uuid(3), k: KEY_C })]);
    world.db.failTx = (txIndex) => txIndex === 2;
    const failed = await world.batch(batch);
    assert.equal(failed.status, 500);
    assert.equal(failed.body['code'], 'infra-error');
    assert.equal(failed.body['success'], false);
    assert.deepEqual(results(failed.body), [[true, null]], 'only the committed event is reported');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in');
    assert.equal(world.db.get('tickets', 't2')?.['status'], 'paid');
    assert.equal(world.db.get('tickets', 't3')?.['status'], 'paid', 'processing stopped at the fault');
    world.db.failTx = null;
    const retried = await world.batch(batch);
    assert.equal(retried.status, 200);
    assert.deepEqual(conflicts(retried.body), ['already-applied', null, null]);
    assert.equal(world.db.get('tickets', 't3')?.['status'], 'checked-in');
    assert.equal(world.db.ids('checkinAttempts').length, 3, 'one audit per event, none doubled');
  });

  describe('B11: door-test tickets', () => {
    const testBatch = (): Rec => batchOf([ev({ k: KEY_T, deviceScannedAt: '2027-06-10T10:00:00.000Z', stampAt: '2027-06-10T09:30:00.000Z', day: '2027-06-10' })]);
    const beta = { 'x-forwarded-host': 'beta.saoc.co.za' };

    test('a test key applies to the doorTestTickets doc and is audited in doorTestAttempts only', async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      seedTicket(world);
      const { body } = await world.batch(testBatch(), beta);
      assert.deepEqual(results(body), [[true, null]]);
      const ticket = world.db.get('doorTestTickets', 'tt1');
      assert.equal(ticket?.['status'], 'checked-in');
      assert.deepEqual(ticket?.['checkinEventIds'], { '2027-06-10': uuid(1) });
      const audit = world.db.get('doorTestAttempts', uuid(1));
      assert.equal(audit?.['env'], 'beta');
      assert.equal(audit?.['source'], 'offline-queued');
      assert.equal(audit?.['bookingRef'], TEST_REF);
      assert.deepEqual(world.db.ids('checkinAttempts'), [], 'the real audit collection is untouched');
      assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid', 'the real ticket collection is untouched');
      const written = world.db.commits.flatMap((commit) => commit.writes.map((w) => w.path));
      assert.deepEqual(written.sort(), ['doorEventBindings/' + uuid(1), 'doorTestAttempts/' + uuid(1), 'doorTestTickets/tt1']);
    });

    test('B11 / C2 (D36-D37): a test scan claimed at 01:30 SAST the next day is decided on the stamp\'s calendar day, at the claimed time', async () => {
      const world = makeWorld({ now: '2027-06-11T05:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      const claimed = '2027-06-10T23:30:00.000Z';
      const { body } = await world.batch(batchOf([ev({ k: KEY_T, deviceScannedAt: claimed, stampAt: '2027-06-10T12:00:00.000Z', day: '2027-06-10' })]), beta);
      assert.deepEqual(results(body), [[true, null]]);
      const ticket = world.db.get('doorTestTickets', 'tt1');
      assert.deepEqual(ticket?.['checkinEventIds'], { '2027-06-10': uuid(1) }, 'the stamp\'s day, not the day after');
      assert.equal(iso(world.db.get('doorTestAttempts', uuid(1))?.['scannedAt']), claimed, 'the time itself is still the effective time');
    });

    test('testing switched off by upload time: test-at-sync, ticket unchanged, still audited in the test collection', async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: null });
      seedTestTicket(world);
      const { body } = await world.batch(testBatch(), beta);
      assert.deepEqual(results(body), [[true, 'test-at-sync']]);
      assert.equal(world.db.get('doorTestTickets', 'tt1')?.['status'], 'paid');
      assert.deepEqual(world.db.ids('doorTestAttempts'), [uuid(1)]);
      assert.deepEqual(world.db.ids('checkinAttempts'), []);
    });

    test('a test ticket issued on beta, uploaded to the live host, is test-at-sync', async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      const { body } = await world.batch(testBatch(), { 'x-forwarded-host': 'saoc.co.za' });
      assert.deepEqual(results(body), [[true, 'test-at-sync']]);
      assert.equal(world.db.get('doorTestTickets', 'tt1')?.['status'], 'paid');
    });

    test('live, inside the real show window, a test ticket is refused even with testing on', async () => {
      const world = makeWorld({ now: NOW_FRI, testing: { on: true, startedAt: new Date('2027-09-24T09:00:00.000Z'), endsAt: new Date('2027-09-25T09:00:00.000Z') } });
      seedTestTicket(world, { env: 'live' });
      const { body } = await world.batch(batchOf([ev({ k: KEY_T })]), { 'x-forwarded-host': 'saoc.co.za' });
      assert.deepEqual(results(body), [[true, 'test-at-sync']]);
      assert.equal(world.db.get('doorTestTickets', 'tt1')?.['status'], 'paid');
    });

    // The first admission is ONLINE at beta and its audit write is lost: the event id is bound but no audit "spends" it,
    // which is the one state where the upload decision turns on the replay recogniser alone.
    const snapT = (world: World): string => JSON.stringify([world.db.get('doorTestTickets', 'tt1'), world.db.get('doorEventBindings', uuid(1))], (_k, v: unknown) => (v instanceof FakeTs ? v.date.toISOString() : v));
    const admitTestOnlineWithoutAudit = async (world: World): Promise<void> => {
      world.db.failDirectCreate = (collection) => collection === 'doorTestAttempts';
      const first = await world.online({ bookingRef: TEST_REF, eventId: uuid(1), deviceId: 'phone-A' }, beta);
      world.db.failDirectCreate = null;
      assert.equal(first.status, 200, 'the beta door admits its own door-test ticket');
      assert.deepEqual(world.db.ids('doorTestAttempts'), [], 'precondition: no audit document exists for the event id');
      assert.ok(world.db.get('doorEventBindings', uuid(1)), 'precondition: the event id is bound');
    };

    test('replay across environments: a LIVE upload carrying an event id bound by a beta door-test admission is duplicate-upload, no audit, nothing changed', async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      await admitTestOnlineWithoutAudit(world);
      const before = snapT(world);
      const commitsBefore = world.db.commits.length;

      const { body } = await world.batch(testBatch(), { 'x-forwarded-host': 'saoc.co.za' });
      assert.deepEqual(results(body), [[false, 'duplicate-upload']], 'never already-applied, never recorded (interfaces.md:182-184, :204-212)');
      assert.equal(snapT(world), before, 'ticket and binding are as they were');
      assert.equal(world.db.commits.length, commitsBefore, 'nothing was written');
      assert.deepEqual(world.db.ids('doorTestAttempts'), [], 'no audit created');
      assert.deepEqual(world.db.ids('checkinAttempts'), [], 'no real audit either');
    });

    test('replay control: the same upload from the BETA host is still already-applied and rewrites neither ticket nor binding', async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      await admitTestOnlineWithoutAudit(world);
      const before = snapT(world);
      const { body } = await world.batch(testBatch(), beta);
      assert.deepEqual(conflicts(body), ['already-applied']);
      assert.equal(snapT(world), before, 'a replay rewrites neither the ticket nor the binding');
    });

    test('a second device scanning the same test ticket the same testing day is duplicate-admit', async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      await world.batch(testBatch(), beta);
      const second = batchOf([ev({ eventId: uuid(2), k: KEY_T, deviceScannedAt: '2027-06-10T10:30:00.000Z', stampAt: '2027-06-10T09:30:00.000Z', day: '2027-06-10' })], 'phone-B');
      const { body } = await world.batch(second, beta);
      assert.deepEqual(results(body), [[true, 'duplicate-admit']]);
    });

    test('a replayed test event answers already-applied like a real ticket (recorded false) and writes nothing', async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      await world.batch(testBatch(), beta);
      const { body } = await world.batch(testBatch(), beta);
      assert.deepEqual(results(body), [[false, 'already-applied']]);
      assert.equal(world.db.commits.length, 1);
    });
  });
});

describe('F5 review follow-ups (PR #326): spent event ids, door-test binding, no day re-derivation', () => {
  const beta = { 'x-forwarded-host': 'beta.saoc.co.za' };

  test('a spent eventId (already audited by a refusal) then a valid reference online: refused 400, no ticket write', async () => {
    const world = makeWorld();
    seedTicket(world);
    const miss = await world.online({ bookingRef: 'SAOC-2027-ZZZZZZZZZZZZ', eventId: uuid(1), deviceId: 'phone-A' });
    assert.notEqual(miss.status, 200);
    assert.ok(world.db.ids('checkinAttempts').includes(uuid(1)), 'the refusal spent the id');
    const commitsBefore = world.db.commits.length;
    const { status } = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(status, 400);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid', 'the ticket is not admitted');
    assert.equal(world.db.get('tickets', 't1')?.['checkIns'], null);
    assert.notEqual(world.db.get('checkinAttempts', uuid(1))?.['outcome'], 'admit', 'the first audit is not rewritten into an admit');
    assert.equal(world.db.ids('doorEventBindings').length, 0, 'nothing was bound');
    assert.equal(world.db.commits.slice(commitsBefore).some((commit) => commit.writes.some((w) => w.path === 'tickets/t1')), false, 'no ticket write');
  });

  test('two door-test tickets with one eventId, online: the second is refused and not admitted', async () => {
    const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
    seedTestTicket(world);
    world.db.seed('doorTestTickets', 'tt2', { ...(world.db.get('doorTestTickets', 'tt1') ?? {}), bookingRef: 'TEST-2027-BBBBBBBBBBBB', doorKey: 'e'.repeat(64) });
    const first = await world.online({ bookingRef: TEST_REF, eventId: uuid(1), deviceId: 'phone-A' }, beta);
    assert.equal(first.status, 200);
    const second = await world.online({ bookingRef: 'TEST-2027-BBBBBBBBBBBB', eventId: uuid(1), deviceId: 'phone-A' }, beta);
    assert.equal(second.status, 400);
    assert.equal(world.db.get('doorTestTickets', 'tt2')?.['status'], 'paid', 'ticket B is unchanged');
    assert.equal(world.db.get('doorTestTickets', 'tt1')?.['status'], 'checked-in');
  });

  test('legacy: checkedInAt set and no checkIns map: the next admission backfills the first day once', async () => {
    const world = makeWorld({ now: '2027-09-25T10:00:00.000Z' });
    seedTicket(world, 't1', { status: 'checked-in', checkedInAt: new FakeTs(new Date('2027-09-24T08:00:00.000Z')), checkIns: null });
    const { status } = await world.online({ bookingRef: REF, eventId: uuid(5), deviceId: 'phone-A' });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(rec(world.db.get('tickets', 't1')?.['checkIns'])).sort(), [FRI, SAT], 'Friday backfilled once, Saturday added');
  });

  // Backfill ruling (5 Dec, BF3/BF5/BF6): the first day is recorded exactly when no value in the map is the
  // same INSTANT as checkedInAt (lib/checkin-day-policy.ts unmappedFirstDay); an existing key is never overwritten.
  const THU = '2027-09-23';
  const backfill = async (checkIns: Rec | null): Promise<Rec> => {
    const world = makeWorld({ now: '2027-09-24T10:00:00.000Z' });
    seedTicket(world, 't1', { status: 'checked-in', checkedInAt: new FakeTs(new Date('2027-09-23T10:00:00.000Z')), checkIns });
    const { status } = await world.online({ bookingRef: REF, eventId: uuid(5), deviceId: 'phone-A' });
    assert.equal(status, 200);
    const map = rec(world.db.get('tickets', 't1')?.['checkIns']);
    return Object.fromEntries(Object.entries(map).map(([day, value]) => [day, iso(value)]));
  };

  test('BF3: a legacy ticket with an EMPTY checkIns map (the issued shape) backfills the first day', async () => {
    assert.deepEqual(await backfill({}), { [THU]: '2027-09-23T10:00:00.000Z', [FRI]: '2027-09-24T10:00:00.000Z' });
  });

  test('BF5: a map without the first instant backfills the first day and keeps the other days', async () => {
    assert.deepEqual(
      await backfill({ [SAT]: new FakeTs(new Date('2027-09-25T10:00:00.000Z')) }),
      { [THU]: '2027-09-23T10:00:00.000Z', [FRI]: '2027-09-24T10:00:00.000Z', [SAT]: '2027-09-25T10:00:00.000Z' },
    );
  });

  test('BF6: a different instant already stored under the first instant\'s day is never overwritten', async () => {
    assert.deepEqual(
      await backfill({ [THU]: new FakeTs(new Date('2027-09-23T09:00:00.000Z')) }),
      { [THU]: '2027-09-23T09:00:00.000Z', [FRI]: '2027-09-24T10:00:00.000Z' },
    );
  });

  test('stamp 21:50Z, scan 23:00Z on a multi-day ticket, then a day-3 admission: checkIns is exactly the stamp day and day 3; a genuine next-day offline admission is still accepted', async () => {
    const world = makeWorld({ now: '2027-09-25T05:00:00.000Z' });
    seedTicket(world);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    const stamp = '2027-09-24T21:50:00.000Z';
    const first = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-24T23:00:00.000Z', stampAt: stamp })]));
    assert.deepEqual(results(first.body), [[true, null]]);
    assert.deepEqual(Object.keys(rec(world.db.get('tickets', 't1')?.['checkIns'])), [FRI], 'the stamp\'s day only');
    world.setNow('2027-09-26T10:00:00.000Z');
    const day3 = await world.online({ bookingRef: REF, eventId: uuid(2), deviceId: 'phone-A' });
    assert.equal(day3.status, 200);
    assert.deepEqual(Object.keys(rec(world.db.get('tickets', 't1')?.['checkIns'])).sort(), [FRI, SUN], 'no Saturday derived from the 01:00 SAST checkedInAt');
    world.setNow('2027-09-25T12:00:00.000Z');
    const nextDay = await world.batch(batchOf([ev({ eventId: uuid(3), k: KEY_B, day: SAT, deviceScannedAt: '2027-09-25T09:00:00.000Z', stampAt: '2027-09-25T08:00:00.000Z' })]));
    assert.deepEqual(results(nextDay.body), [[true, null]]);
    assert.deepEqual(Object.keys(rec(world.db.get('tickets', 't2')?.['checkIns'])), [SAT]);
  });
});

describe('F5 offline upload: scan-time clamp (spec B7 clamp rule)', () => {
  async function upload(over: Partial<WireEvent>, now = NOW_FRI): Promise<Rec | undefined> {
    const world = makeWorld({ now });
    seedTicket(world);
    const { status } = await world.batch(batchOf([ev(over)]));
    assert.equal(status, 200);
    return world.db.get('checkinAttempts', uuid(1));
  }

  test('a scan time in the future is clamped to the upload time and marked clockSuspect', async () => {
    const audit = await upload({ deviceScannedAt: '2027-09-24T20:00:00.000Z' });
    assert.equal(iso(audit?.['scannedAt']), NOW_FRI);
    assert.equal(iso(audit?.['deviceScannedAt']), '2027-09-24T20:00:00.000Z', 'the claim is kept as sent');
    assert.equal(audit?.['clockSuspect'], true);
  });

  test('a future claim within 5 minutes is clamped but not suspect; beyond 5 minutes it is', async () => {
    const near = await upload({ deviceScannedAt: '2027-09-24T12:05:00.000Z' });
    assert.equal(iso(near?.['scannedAt']), NOW_FRI);
    assert.equal(near?.['clockSuspect'], false);
    const far = await upload({ deviceScannedAt: '2027-09-24T12:05:00.001Z' });
    assert.equal(far?.['clockSuspect'], true);
  });

  test('a scan time before the list the phone used is raised to that list time', async () => {
    const audit = await upload({ deviceScannedAt: '2027-09-24T01:00:00.000Z', stampAt: '2027-09-24T06:00:00.000Z' });
    assert.equal(iso(audit?.['scannedAt']), '2027-09-24T06:00:00.000Z');
    assert.equal(audit?.['clockSuspect'], true);
  });

  test('a measured clock offset corrects the phone time before the clamp, and a good clock is not suspect', async () => {
    const audit = await upload({ deviceScannedAt: '2027-09-24T07:00:00.000Z', clockOffsetMs: 3600000 });
    assert.equal(iso(audit?.['scannedAt']), '2027-09-24T08:00:00.000Z');
    assert.equal(audit?.['clockSuspect'], false);
  });

  test('B13 grant cap: a scan claimed later than the list time plus 12 hours is held at that cap and is suspect', async () => {
    const audit = await upload({ deviceScannedAt: '2027-09-24T11:30:00.000Z', stampAt: '2027-09-24T06:00:00.000Z' }, '2027-09-24T22:00:00.000Z');
    assert.equal(iso(audit?.['scannedAt']), '2027-09-24T11:30:00.000Z', 'inside the grant: honoured');
    assert.equal(audit?.['clockSuspect'], false);
    const late = await upload({ deviceScannedAt: '2027-09-24T21:00:00.000Z', stampAt: '2027-09-24T06:00:00.000Z' }, '2027-09-24T22:00:00.000Z');
    assert.equal(iso(late?.['scannedAt']), '2027-09-24T18:00:00.000Z', 'stamp + 12 h, not the upload time');
    assert.equal(late?.['clockSuspect'], true);
  });

  test('B13 grant cap: the cap is exactly 12 hours (stamp + 12 h is kept unflagged, one millisecond more is held at it)', async () => {
    const edge = await upload({ deviceScannedAt: '2027-09-24T18:00:00.000Z', stampAt: '2027-09-24T06:00:00.000Z' }, '2027-09-24T22:00:00.000Z');
    assert.equal(iso(edge?.['scannedAt']), '2027-09-24T18:00:00.000Z');
    assert.equal(edge?.['clockSuspect'], false);
    const over = await upload({ deviceScannedAt: '2027-09-24T18:00:00.001Z', stampAt: '2027-09-24T06:00:00.000Z' }, '2027-09-24T22:00:00.000Z');
    assert.equal(iso(over?.['scannedAt']), '2027-09-24T18:00:00.000Z');
  });

  test('B13 replayed older stamp: a valid 28 hour old stamp cannot carry a scan onto a later day; it is held at stamp + 12 h and flagged', async () => {
    // A weekend pass is not valid Thursday. The phone replays a Thursday list at Friday noon and claims a Friday scan.
    const world = makeWorld({ now: NOW_FRI });
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-24T08:00:00.000Z', stampAt: '2027-09-23T08:00:00.000Z' })]));
    assert.deepEqual(results(body), [[true, 'wrong_day-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(iso(audit?.['scannedAt']), '2027-09-23T20:00:00.000Z');
    assert.equal(audit?.['clockSuspect'], true);
  });

  test('B13 48 hours: a stamp older than 48 hours is unverified-time-at-sync, never applied, even for a day the ticket was valid', async () => {
    const world = makeWorld({ now: '2027-09-26T12:00:00.000Z' });
    seedTicket(world, 't1', { ticketType: 'vip' });
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-23T09:00:00.000Z', stampAt: '2027-09-23T08:00:00.000Z' })]));
    assert.deepEqual(results(body), [[true, 'unverified-time-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(iso(audit?.['scannedAt']), '2027-09-26T12:00:00.000Z', 'recorded at the upload time, never the phone claim');
    assert.equal(audit?.['clockSuspect'], true);
  });

  test('B13 48 hours: exactly 48 hours old is still verified; one millisecond older is not', async () => {
    const at = async (stampAt: string) => {
      const world = makeWorld({ now: '2027-09-26T08:00:00.000Z' });
      seedTicket(world);
      const { body } = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-24T09:00:00.000Z', stampAt })]));
      return results(body);
    };
    assert.deepEqual(await at('2027-09-24T08:00:00.000Z'), [[true, null]]);
    assert.deepEqual(await at('2027-09-24T07:59:59.999Z'), [[true, 'unverified-time-at-sync']]);
  });

  test('B13 a stamp from the future (after the upload) is unverified-time-at-sync', async () => {
    const world = makeWorld({ now: NOW_FRI });
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev({ stampAt: '2027-09-24T12:00:00.001Z' })]));
    assert.deepEqual(results(body), [[true, 'unverified-time-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });
});

describe('F5 offline upload: ruling C2 (list calendar day, 02:00 SAST cutoff) and eventId binding', () => {
  // SAST is UTC+2. Stamp 12:00Z Fri = 14:00 SAST Fri. Claim 23:30Z Fri = 01:30 SAST Sat, inside the 02:00 cutoff.
  const AFTERNOON_STAMP = '2027-09-24T12:00:00.000Z';
  const CLAIM_0130_SAST_SAT = '2027-09-24T23:30:00.000Z';
  const UPLOAD_SAT_MORNING = '2027-09-25T05:00:00.000Z';

  test('C2 (1): an afternoon list with a scan claimed at 01:30 SAST the next day is recorded on the list day, at the claimed time', async () => {
    const world = makeWorld({ now: UPLOAD_SAT_MORNING });
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: CLAIM_0130_SAST_SAT, stampAt: AFTERNOON_STAMP })]));
    assert.deepEqual(results(body), [[true, null]]);
    const ticket = world.db.get('tickets', 't1');
    assert.deepEqual(Object.keys(rec(ticket?.['checkIns'])), [FRI], 'the stamp\'s calendar day, not Saturday');
    assert.deepEqual(ticket?.['checkinEventIds'], { [FRI]: uuid(1) });
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(iso(audit?.['scannedAt']), CLAIM_0130_SAST_SAT, 'the time itself is still the effective time');
    assert.equal(audit?.['clockSuspect'], false, 'moving the decision day never sets clockSuspect');
  });

  test('C2 (1): the same scan on a ticket chosen for the next day is wrong_day-at-sync: a list cannot carry a scan onto the next calendar day', async () => {
    const world = makeWorld({ now: UPLOAD_SAT_MORNING });
    seedTicket(world, 't1', { ticketType: 'day-visitor', chosenDay: SAT });
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: CLAIM_0130_SAST_SAT, stampAt: AFTERNOON_STAMP })]));
    assert.deepEqual(results(body), [[true, 'wrong_day-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('C2 (a): the upper clamp is the 02:00 SAST cutoff (one ms before 00:00Z), earlier than stamp + 12 h, and the scan is suspect', async () => {
    const world = makeWorld({ now: UPLOAD_SAT_MORNING });
    seedTicket(world);
    // 02:30 SAST Saturday is after the cutoff; stamp + 12 h would be exactly 00:00Z, one ms later than the cutoff.
    const { body } = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-25T00:30:00.000Z', stampAt: AFTERNOON_STAMP })]));
    assert.deepEqual(results(body), [[true, null]]);
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(iso(audit?.['scannedAt']), '2027-09-24T23:59:59.999Z');
    assert.equal(audit?.['clockSuspect'], true);
    assert.deepEqual(Object.keys(rec(world.db.get('tickets', 't1')?.['checkIns'])), [FRI]);
  });

  test('C2 (a): the cutoff is exact: 23:59:59.999Z is kept, one ms later is held at it', async () => {
    const at = async (claim: string) => {
      const world = makeWorld({ now: UPLOAD_SAT_MORNING });
      seedTicket(world);
      await world.batch(batchOf([ev({ deviceScannedAt: claim, stampAt: AFTERNOON_STAMP })]));
      return iso(world.db.get('checkinAttempts', uuid(1))?.['scannedAt']);
    };
    assert.equal(await at('2027-09-24T23:59:59.999Z'), '2027-09-24T23:59:59.999Z');
    assert.equal(await at('2027-09-25T00:00:00.000Z'), '2027-09-24T23:59:59.999Z');
  });

  test('eventId binding: an eventId recorded for ticket A, uploaded again with ticket B\'s key in a later request, is duplicate-upload and changes nothing', async () => {
    const world = makeWorld();
    seedTicket(world);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    const first = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(results(first.body), [[true, null]]);
    const commitsBefore = world.db.commits.length;
    const second = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_B })]));
    assert.deepEqual(results(second.body), [[false, 'duplicate-upload']]);
    assert.equal(world.db.get('tickets', 't2')?.['status'], 'paid', 'ticket B is unchanged');
    assert.equal(world.db.get('tickets', 't2')?.['checkIns'], null);
    assert.deepEqual(world.db.ids('checkinAttempts'), [uuid(1)], 'no second audit record');
    assert.equal(world.db.get('checkinAttempts', uuid(1))?.['bookingRef'], REF, 'the record still names ticket A');
    assert.equal(world.db.commits.length, commitsBefore, 'nothing was written');
  });

  test('eventId binding: the same eventId for ticket A then ticket B inside one batch applies A only; B is duplicate-upload and unchanged', async () => {
    const world = makeWorld();
    seedTicket(world);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A }), ev({ eventId: uuid(1), k: KEY_B })]));
    assert.deepEqual(results(body), [[true, null], [false, 'duplicate-upload']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in');
    assert.equal(world.db.get('tickets', 't2')?.['status'], 'paid');
    assert.deepEqual(world.db.ids('checkinAttempts'), [uuid(1)]);
    assert.equal(world.db.commits.length, 1, 'one writing transaction, for A');
  });

  test('eventId binding: an eventId already used by a refusal cannot be reused to admit a ticket', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.batch(batchOf([ev({ eventId: uuid(1), outcome: 'not-on-device', k: KEY_C, day: null })]));
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(results(body), [[false, 'duplicate-upload']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });
});

describe('F5 offline upload: signed list stamp (ruling C, rows B13 and B14)', () => {
  const unverified = async (over: EvOptions, worldOptions: WorldOptions = {}) => {
    const world = makeWorld(worldOptions);
    seedTicket(world);
    const { status, body } = await world.batch(batchOf([ev(over)]));
    assert.equal(status, 200);
    return { world, results: results(body) };
  };

  const REDATED = `v1.${new Date('2027-09-24T11:00:00.000Z').getTime()}.${stampOf('2027-09-24T06:00:00.000Z').split('.')[2]}`;
  const FORGERIES: Array<[string, EvOptions, WorldOptions]> = [
    ['no listStamp (null)', { listStamp: null }, {}],
    ['listStamp of the wrong type (a number)', { listStamp: 1790000000000 }, {}],
    ['listStamp oversized', { listStamp: 'v1.' + '9'.repeat(200) }, {}],
    ['listStamp that is not the stamp format', { listStamp: '2027-09-24T06:00:00.000Z' }, {}],
    ['stamp signed with another key', { listStamp: stampOf('2027-09-24T06:00:00.000Z', SHOW_ID, OTHER_STAMP_KEY) }, {}],
    ['stamp signed for another show', { listStamp: stampOf('2027-09-24T06:00:00.000Z', 'someOtherShow') }, {}],
    ['stamp with one signature digit changed', { listStamp: stampOf('2027-09-24T06:00:00.000Z').replace(/.$/, (c) => (c === '0' ? '1' : '0')) }, {}],
    ['a genuine signature moved to a later time (re-dated stamp)', { listStamp: REDATED }, {}],
    ['an all-zero signature', { listStamp: `v1.${new Date('2027-09-24T06:00:00.000Z').getTime()}.${'0'.repeat(64)}` }, {}],
    ['the phone own manifestServerNow claim with no stamp', { listStamp: null, manifestServerNow: '2027-09-24T06:00:00.000Z' }, {}],
    ['no show key stored yet (before the first manifest call)', {}, { noVerifiers: true }],
  ];

  for (const [name, over, worldOptions] of FORGERIES) {
    test(`B13: ${name} is unverified-time-at-sync, never applied, recorded at the upload time`, async () => {
      const { world, results: got } = await unverified(over, worldOptions);
      assert.deepEqual(got, [[true, 'unverified-time-at-sync']]);
      assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid', 'the ticket is untouched');
      assert.equal(world.db.get('tickets', 't1')?.['checkIns'], null);
      const audit = world.db.get('checkinAttempts', uuid(1));
      assert.equal(audit?.['conflict'], 'unverified-time-at-sync');
      assert.equal(iso(audit?.['scannedAt']), NOW_FRI);
      assert.equal(audit?.['clockSuspect'], true);
      assert.deepEqual(world.db.commits.flatMap((c) => c.writes.map((w) => w.path)), ['checkinAttempts/' + uuid(1)], 'only the audit is written');
    });
  }

  test('B13: the phone\'s own manifestServerNow claim is never read: a valid stamp decides the time whatever the claim says', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev({ manifestServerNow: '1970-01-01T00:00:00.000Z', deviceScannedAt: '2027-09-24T01:00:00.000Z' })]));
    assert.deepEqual(results(body), [[true, null]]);
    assert.equal(iso(world.db.get('checkinAttempts', uuid(1))?.['scannedAt']), '2027-09-24T06:00:00.000Z', 'raised to the signed stamp time');
  });

  test('B13: a missing stamp does not refuse the batch: the other events in it still apply', async () => {
    const world = makeWorld();
    seedTicket(world);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    const { status, body } = await world.batch(batchOf([ev({ eventId: uuid(1), listStamp: null }), ev({ eventId: uuid(2), k: KEY_B })]));
    assert.equal(status, 200);
    assert.deepEqual(results(body), [[true, 'unverified-time-at-sync'], [true, null]]);
  });

  test('B13: a refusal the phone made needs neither stamp nor proof: it is audited so the queue drains', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { status, body } = await world.batch(batchOf([ev({ outcome: 'not-on-device', k: KEY_C, day: null, listStamp: null, scanProof: null })]));
    assert.equal(status, 200);
    assert.deepEqual(results(body), [[true, null]]);
  });

  test('B13: when the verification inputs cannot be read the upload is a 503 and nothing is written', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.failPlainReads = true;
    const { status, body } = await world.batch(batchOf([ev()]));
    assert.equal(status, 503);
    assert.equal(body['code'], 'unavailable');
    assert.equal(world.db.txCount, 0);
    assert.equal(world.db.commits.length, 0);
  });
});

describe('F5 offline upload: scan proof (ruling B, row B12)', () => {
  async function conflictFor(over: EvOptions, ticket: Rec = {}, worldOptions: WorldOptions = {}) {
    const world = makeWorld(worldOptions);
    seedTicket(world, 't1', ticket);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    const { status, body } = await world.batch(batchOf([ev(over)]));
    assert.equal(status, 200);
    return { world, results: results(body) };
  }

  const BAD_PROOFS: Array<[string, EvOptions]> = [
    ['no scanProof', { scanProof: null }],
    ['a scanProof of the wrong type', { scanProof: 12345 }],
    ['a scanProof that is too short', { scanProof: 'ab'.repeat(31) }],
    ['a scanProof that is not hex', { scanProof: 'z'.repeat(64) }],
    ['an upper-case spelling of the right proof', { scanProof: proofOf(REF, uuid(1), KEY_A).toUpperCase() }],
    ['a proof of all zeros', { scanProof: '0'.repeat(64) }],
    ['the door key itself sent as the proof (the list gives every phone every key)', { scanProof: KEY_A }],
    ['a proof with one digit changed', { scanProof: proofOf(REF, uuid(1), KEY_A).replace(/.$/, (c) => (c === '0' ? '1' : '0')) }],
    ['a proof computed for another event id (a captured proof replayed under a new event)', { scanProof: proofOf(REF, uuid(9), KEY_A) }],
    ['a proof computed for another door key (event for ticket A, proof taken from ticket B)', { scanProof: proofOf('SAOC-2027-BBBBBBBBBBBB', uuid(1), KEY_A) }],
    ['a proof for the same key computed with another show\'s salt', { scanProof: proofOf(REF, uuid(1), KEY_A, '11'.repeat(16)) }],
  ];

  for (const [name, over] of BAD_PROOFS) {
    test(`B12: ${name} is no-scan-proof-at-sync: the admit is recorded and never applied`, async () => {
      const { world, results: got } = await conflictFor(over);
      assert.deepEqual(got, [[true, 'no-scan-proof-at-sync']]);
      assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
      assert.equal(world.db.get('tickets', 't1')?.['checkIns'], null);
      assert.equal(world.db.get('tickets', 't1')?.['checkinEventIds'], undefined);
      assert.equal(world.db.get('checkinAttempts', uuid(1))?.['conflict'], 'no-scan-proof-at-sync');
      assert.deepEqual(world.db.commits.flatMap((c) => c.writes.map((w) => w.path)), ['checkinAttempts/' + uuid(1)], 'only the audit is written');
    });
  }

  test('B12: the right proof is accepted (the rows above fail for the proof, not for the fixture)', async () => {
    const { world, results: got } = await conflictFor({});
    assert.deepEqual(got, [[true, null]]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in');
  });

  test('B12: a proof computed for ticket A is rejected for ticket B', async () => {
    const world = makeWorld();
    seedTicket(world);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    // A phone that scanned A tries to admit B with A's proof for the same event id.
    const { body } = await world.batch(batchOf([ev({ k: KEY_B, scanProof: proofOf(REF, uuid(1), KEY_B) })]));
    assert.deepEqual(results(body), [[true, 'no-scan-proof-at-sync']]);
    assert.equal(world.db.get('tickets', 't2')?.['status'], 'paid');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('B12: no show salt stored yet: every admit is unverified, never trusted', async () => {
    const { world, results: got } = await conflictFor({}, {}, { noVerifiers: true });
    assert.deepEqual(got, [[true, 'unverified-time-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('B12: a ticket with no booking reference cannot be proven and is not applied', async () => {
    const { world, results: got } = await conflictFor({}, { bookingRef: null });
    assert.deepEqual(got, [[true, 'no-scan-proof-at-sync']]);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('B12: the proof is also required for a door-test ticket', async () => {
    const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
    seedTestTicket(world);
    const base = { k: KEY_T, deviceScannedAt: '2027-06-10T10:00:00.000Z', stampAt: '2027-06-10T09:30:00.000Z', day: '2027-06-10' };
    const { body } = await world.batch(batchOf([ev({ ...base, scanProof: null })]), { 'x-forwarded-host': 'beta.saoc.co.za' });
    assert.deepEqual(results(body), [[true, 'no-scan-proof-at-sync']]);
    assert.equal(world.db.get('doorTestTickets', 'tt1')?.['status'], 'paid');
  });

  test('B12: the proof is judged before the ticket rules: a voided ticket with a bad proof reports the proof, with a good proof the void', async () => {
    const voided = { voidedAt: new FakeTs(new Date('2027-09-24T07:00:00Z')) };
    const bad = await conflictFor({ scanProof: null }, voided);
    assert.deepEqual(bad.results, [[true, 'no-scan-proof-at-sync']]);
    const good = await conflictFor({}, voided);
    assert.deepEqual(good.results, [[true, 'void-at-sync']]);
  });

  test('B12: a refused proof leaks nothing about the ticket in the response', async () => {
    const { world } = await conflictFor({ scanProof: null });
    const again = await world.batch(batchOf([ev({ eventId: uuid(7), scanProof: null })]));
    const text = JSON.stringify(again.body);
    assert.ok(!text.includes('Guest Person') && !text.includes(REF) && !text.includes('order-1'));
  });
});

describe('F5 offline upload: key material stays out of every answer and record (rulings B and C)', () => {
  test('neither the stamp key, a scan key nor a proof appears in a response body, a stored record or a write, on every outcome', async () => {
    const world = makeWorld();
    seedTicket(world);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: 'SAOC-2027-BBBBBBBBBBBB' });
    const good = ev({ eventId: uuid(1) });
    const badProof = ev({ eventId: uuid(2), k: KEY_B, scanProof: proofOf(REF, uuid(2), KEY_B) });
    const badStamp = ev({ eventId: uuid(3), k: KEY_C, listStamp: stampOf('2027-09-24T06:00:00.000Z', SHOW_ID, OTHER_STAMP_KEY) });
    const refusal = ev({ eventId: uuid(4), outcome: 'not-on-device', k: KEY_C, day: null });
    const { body } = await world.batch(batchOf([good, badProof, badStamp, refusal]));
    assert.deepEqual(results(body).map((r) => r[1]), [null, 'no-scan-proof-at-sync', 'unverified-time-at-sync', null]);
    const everything = JSON.stringify([
      body,
      [...world.db.collections.entries()].filter(([name]) => name !== 'doorConfig' && name !== 'doorStampKeys').map(([name, docs]) => [name, [...docs.values()].map((d) => d.data)]),
      world.db.commits.map((c) => c.writes),
    ]);
    const hidden = [
      STAMP_KEY, OTHER_STAMP_KEY,
      scanKeyOf(REF).toString('hex'), scanKeyOf('SAOC-2027-BBBBBBBBBBBB').toString('hex'),
      String(good.scanProof), String(badProof.scanProof), String(good.listStamp),
    ];
    for (const value of hidden) assert.ok(!everything.includes(value), `key material leaked into an answer or a stored record: ${value.slice(0, 12)}`);
  });
});

describe('F5 online check-in changes (C1, C2) and the lost-event defect', () => {
  test('C1: an admit with eventId writes checkinEventIds[day] and doorUpdatedAt in the SAME commit; the audit id is the eventId', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { status } = await world.online({ bookingRef: REF, eventId: uuid(7), deviceId: 'phone-A' });
    assert.equal(status, 200);
    assert.equal(world.db.commits.length, 1, 'one transaction for the admission');
    const write = world.db.commits[0]?.writes[0];
    assert.equal(write?.path, 'tickets/t1');
    assert.deepEqual(write?.data['checkinEventIds'], { [FRI]: uuid(7) });
    assert.equal(iso(write?.data['doorUpdatedAt']), NOW_FRI);
    assert.deepEqual(world.db.ids('checkinAttempts'), [uuid(7)]);
    const audit = world.db.get('checkinAttempts', uuid(7));
    assert.equal(audit?.['outcome'], 'admit');
    assert.equal(audit?.['source'], 'online');
    assert.equal(audit?.['deviceId'], 'phone-A');
    assert.equal(audit?.['scannedByUid'], 'uploader-uid');
  });

  test('C1: without an eventId the admit still sets doorUpdatedAt and writes no checkinEventIds field', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.online({ bookingRef: REF });
    const write = world.db.commits[0]?.writes[0];
    assert.equal(Object.hasOwn(write?.data ?? {}, 'checkinEventIds'), false);
    assert.equal(iso(write?.data['doorUpdatedAt']), NOW_FRI);
    assert.equal(world.db.ids('checkinAttempts').length, 1);
  });

  test('C1: a malformed eventId is a 400 and does not claim the event id for its audit', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { status } = await world.online({ bookingRef: REF, eventId: 'nope' });
    assert.equal(status, 400);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    assert.equal(world.db.ids('checkinAttempts').includes('nope'), false);
  });

  test('C1: a second online scan with a fresh eventId on the same day is refused and audited under that new id', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.online({ bookingRef: REF, eventId: uuid(7) });
    const { status } = await world.online({ bookingRef: REF, eventId: uuid(8) });
    assert.equal(status, 409);
    assert.equal(world.db.get('checkinAttempts', uuid(8))?.['outcome'], 'already-checked-in');
    assert.deepEqual(world.db.get('tickets', 't1')?.['checkinEventIds'], { [FRI]: uuid(7) });
  });

  test('C2: the success body is exactly the trimmed shape and leaks no buyer or payment fields', async () => {
    const world = makeWorld();
    seedTicket(world);
    const { status, body, response } = await world.online({ bookingRef: REF });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ['firstAdmission', 'serverNow', 'success', 'ticket']);
    assert.deepEqual(Object.keys(rec(body['ticket'])).sort(), ['attendeeName', 'bookingRef', 'checkInDays', 'day', 'ticketType']);
    assert.deepEqual(body['ticket'], { attendeeName: 'Guest Person', ticketType: 'weekend-pass', bookingRef: REF, day: FRI, checkInDays: [FRI] });
    assert.equal(body['serverNow'], NOW_FRI);
    const text = await response.text();
    for (const secret of ['guest.person', 'order-1', 'mp-secret-1', 'pf-secret-1', '45000', 'attendeeEmail', 'amount', 'orderId']) {
      assert.equal(text.includes(secret), false, `response leaked ${secret}`);
    }
  });

  test('C2: a refusal body carries the code, the message and serverNow, and no ticket data', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { status: 'reserved' });
    const { status, body } = await world.online({ bookingRef: REF });
    assert.equal(status, 403);
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'serverNow', 'success']);
  });

  test('D1 (red before commit 287c147e, green after): a scan that failed online with a 5xx and was then queued under the same eventId is admitted exactly once by the upload', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.failTx = (txIndex) => txIndex === 1;
    const failed = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(failed.status, 500, 'the online attempt fails after the phone sent its event id');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid', 'nothing was admitted');
    world.db.failTx = null;

    world.setNow('2027-09-24T12:30:00.000Z');
    const upload = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-24T12:00:05.000Z', stampAt: '2027-09-24T06:00:00.000Z' })]));
    assert.equal(upload.status, 200);
    const ticket = world.db.get('tickets', 't1');
    assert.equal(ticket?.['status'], 'checked-in', 'the queued admission must reach the ticket');
    assert.deepEqual(ticket?.['checkinEventIds'], { [FRI]: uuid(1) });
    assert.deepEqual(results(upload.body), [[true, null]]);

    const replay = await world.batch(batchOf([ev({ deviceScannedAt: '2027-09-24T12:00:05.000Z', stampAt: '2027-09-24T06:00:00.000Z' })]));
    assert.deepEqual(conflicts(replay.body), ['already-applied'], 'admitted once, not twice');
  });
});

describe('F5 event-id binding (doorEventBindings/{eventId} = {ticketPath, day})', () => {
  const REF_B = 'SAOC-2027-BBBBBBBBBBBB';
  const twoTickets = (world: ReturnType<typeof makeWorld>): void => {
    seedTicket(world);
    seedTicket(world, 't2', { doorKey: KEY_B, bookingRef: REF_B });
  };

  test('B15 online: two different valid tickets with the same eventId: the second is a 400 with the existing sentence, no ticket write, audited malformed under an auto id', async () => {
    const world = makeWorld();
    twoTickets(world);
    const first = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(first.status, 200);
    const commitsBefore = world.db.commits.length;
    const second = await world.online({ bookingRef: REF_B, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(second.status, 400);
    assert.equal(second.body['error'], 'Invalid request body.', 'no new sentence');
    assert.equal(world.db.get('tickets', 't2')?.['status'], 'paid', 'ticket B is unchanged');
    assert.equal(world.db.commits.length, commitsBefore, 'no ticket write');
    assert.equal(world.db.get('checkinAttempts', uuid(1))?.['outcome'], 'admit', 'the id still names ticket A\'s admit');
    const others = world.db.ids('checkinAttempts').filter((id) => id !== uuid(1));
    assert.equal(others.length, 1, 'exactly one extra audit record');
    assert.equal(world.db.get('checkinAttempts', others[0] ?? '')?.['outcome'], 'malformed');
    assert.deepEqual(world.db.ids('doorEventBindings'), [uuid(1)]);
  });

  test('online (2): the same ticket and eventId twice returns the first answer, writes nothing, and leaves one binding doc', async () => {
    const world = makeWorld();
    seedTicket(world);
    const first = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(first.status, 200);
    const commitsBefore = world.db.commits.length;
    const second = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(second.status, 200);
    assert.equal(rec(second.body['ticket'])['day'], rec(first.body['ticket'])['day']);
    assert.equal(second.body['firstAdmission'], first.body['firstAdmission']);
    assert.equal(world.db.commits.length, commitsBefore, 'no ticket write');
    assert.deepEqual(world.db.ids('doorEventBindings'), [uuid(1)]);
    const binding = world.db.get('doorEventBindings', uuid(1));
    assert.equal(binding?.['ticketPath'], 'tickets/t1');
    assert.equal(binding?.['day'], FRI);
  });

  test('B15 (3) an online admit of A whose audit write failed still binds the id: an upload of it against ticket B is duplicate-upload and applies nothing', async () => {
    const world = makeWorld();
    twoTickets(world);
    world.db.failDirectCreate = (collection) => collection === 'checkinAttempts';
    const online = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(online.status, 200, 'an audit failure never blocks the admission');
    world.db.failDirectCreate = null;
    assert.deepEqual(world.db.ids('checkinAttempts'), [], 'the audit really was lost');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in');

    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_B })]));
    assert.deepEqual(conflicts(body), ['duplicate-upload']);
    assert.equal(world.db.get('tickets', 't2')?.['status'], 'paid', 'ticket B is unchanged');
    assert.equal(world.db.get('tickets', 't2')?.['checkIns'], null);
    assert.equal(world.db.get('doorEventBindings', uuid(1))?.['ticketPath'], 'tickets/t1', 'the binding still names A');
  });

  test('B4 (4) an online admit of A whose audit write failed: an upload of that eventId against A is already-applied and A is not admitted twice', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.failDirectCreate = (collection) => collection === 'checkinAttempts';
    await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    world.db.failDirectCreate = null;
    const before = world.db.get('tickets', 't1');
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(conflicts(body), ['already-applied']);
    assert.deepEqual(world.db.get('tickets', 't1'), before, 'ticket A is exactly as the online admit left it');
  });

  test('round 3 (1): an online door-test admit with an eventId leaves checkinEventIds {day: eventId} on the door-test ticket doc', async () => {
    const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
    seedTestTicket(world);
    const { status } = await world.online({ bookingRef: TEST_REF, eventId: uuid(1), deviceId: 'phone-A' }, { 'x-forwarded-host': 'beta.saoc.co.za' });
    assert.equal(status, 200);
    const ids = rec(world.db.get('doorTestTickets', 'tt1')?.['checkinEventIds']);
    assert.deepEqual(Object.values(ids), [uuid(1)], 'the test ticket carries its event id');
    assert.equal(Object.keys(ids).length, 1, 'exactly one day entry');
  });

  test('round 3 (2) an online admit of A whose audit write failed, then an uploaded REFUSAL with that eventId: duplicate-upload, not recorded, no audit written', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.failDirectCreate = (collection) => collection === 'checkinAttempts';
    const online = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(online.status, 200);
    world.db.failDirectCreate = null;
    assert.deepEqual(world.db.ids('checkinAttempts'), [], 'the audit really was lost');
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), outcome: 'not-on-device', day: null })]));
    assert.deepEqual(results(body), [[false, 'duplicate-upload']]);
    assert.deepEqual(world.db.ids('checkinAttempts'), [], 'the refusal wrote no audit under the bound id');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in', 'ticket A stays admitted');
  });

  test('round 3 (A) a lost online audit is repaired once by the upload of the same event for the SAME ticket; the next replay writes nothing', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.failDirectCreate = (collection) => collection === 'checkinAttempts';
    await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    world.db.failDirectCreate = null;
    const ticketBefore = world.db.get('tickets', 't1');
    const bindingBefore = world.db.get('doorEventBindings', uuid(1));
    const first = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(results(first.body), [[true, 'already-applied']], 'recorded true: the audit line is repaired');
    assert.deepEqual(world.db.ids('checkinAttempts'), [uuid(1)], 'one audit under the event id');
    const audit = rec(world.db.get('checkinAttempts', uuid(1)));
    assert.equal(audit['outcome'], 'admit');
    assert.equal(audit['conflict'], 'already-applied');
    assert.deepEqual(world.db.get('tickets', 't1'), ticketBefore, 'ticket not written');
    assert.deepEqual(world.db.get('doorEventBindings', uuid(1)), bindingBefore, 'binding not rewritten');
    const commitsAfterFirst = world.db.commits.length;
    const second = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(results(second.body), [[false, 'already-applied']], 'second replay: recorded false');
    assert.equal(world.db.commits.length, commitsAfterFirst, 'no write');
    assert.deepEqual(world.db.ids('checkinAttempts'), [uuid(1)]);
  });

  test('round 3 (2b) after a lost audit, an uploaded event with an UNKNOWN key under the bound eventId: duplicate-upload, no audit, no ticket write', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.failDirectCreate = (collection) => collection === 'checkinAttempts';
    await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    world.db.failDirectCreate = null;
    const before = world.db.get('tickets', 't1');
    const commitsBefore = world.db.commits.length;
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: 'f'.repeat(64) })]));
    assert.deepEqual(conflicts(body), ['duplicate-upload']);
    assert.deepEqual(world.db.ids('checkinAttempts'), [], 'no audit under the bound id');
    assert.deepEqual(world.db.get('tickets', 't1'), before, 'no ticket write');
    assert.equal(world.db.commits.length, commitsBefore, 'nothing committed');
  });

  test('round 3 (3) online mirror, real ticket: a not-found under an id that already has a binding is refused and not audited under that id', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.failDirectCreate = (collection) => collection === 'checkinAttempts';
    const first = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(first.status, 200);
    world.db.failDirectCreate = null;
    const second = await world.online({ bookingRef: 'SAOC-2027-ZZZZZZZZZZZZ', eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(second.status, 400, `refused as event-id-conflict, got ${second.status}`);
    assert.equal(second.body['error'], 'Invalid request body.', 'no new sentence');
    assert.equal(world.db.ids('checkinAttempts').includes(uuid(1)), false, 'nothing audited under the bound id');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in');
  });

  test('round 3 (3) online mirror, door-test ticket: a not-found under an id that already has a binding is refused and not audited under that id', async () => {
    const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
    seedTestTicket(world);
    const betaHost = { 'x-forwarded-host': 'beta.saoc.co.za' };
    world.db.failDirectCreate = (collection) => collection === 'doorTestAttempts';
    const first = await world.online({ bookingRef: TEST_REF, eventId: uuid(1), deviceId: 'phone-A' }, betaHost);
    assert.equal(first.status, 200);
    world.db.failDirectCreate = null;
    const second = await world.online({ bookingRef: 'TEST-2027-ZZZZZZZZZZZZ', eventId: uuid(1), deviceId: 'phone-A' }, betaHost);
    assert.equal(second.status, 400, `refused as event-id-conflict, got ${second.status}`);
    assert.equal(world.db.ids('doorTestAttempts').includes(uuid(1)), false, 'nothing audited under the bound id');
    assert.equal(world.db.get('doorTestTickets', 'tt1')?.['status'], 'checked-in');
  });

  test('B15 (5) an unparseable doorEventBindings doc: nothing is applied, duplicate-upload on upload and a 400 online', async () => {
    const world = makeWorld();
    seedTicket(world);
    world.db.seed('doorEventBindings', uuid(1), { ticketPath: 42, day: null });
    const upload = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(conflicts(upload.body), ['duplicate-upload']);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    const online = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(online.status, 400);
    assert.equal(online.body['error'], 'Invalid request body.', 'no new sentence');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
  });

  test('a binding for a replayed upload of the same ticket is not duplicated: two uploads of one event leave one binding doc', async () => {
    const world = makeWorld();
    seedTicket(world);
    await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(world.db.ids('doorEventBindings'), [uuid(1)]);
  });
});

// ---------------------------------------------------------------------------------------------
// Split F3 (goldens/interfaces.md "Amended 5 Dec"): an unknown request environment is refused at the
// door before anything is read, parsed, counted or written. The two routes below run the REAL host
// resolver (the world forwards the host header untouched).
// ---------------------------------------------------------------------------------------------
const UNKNOWN_HOSTS: ReadonlyArray<readonly [string, Record<string, string>]> = [
  ['an unlisted host', { 'x-forwarded-host': 'evil.example' }],
  ['a host list holding beta and live', { 'x-forwarded-host': 'beta.saoc.co.za, saoc.co.za' }],
  ['a forwarded beta host sent to the live host', { host: 'saoc.co.za', 'x-forwarded-host': 'beta.saoc.co.za' }],
  ['a forwarded live host sent to the beta host', { host: 'beta.saoc.co.za', 'x-forwarded-host': 'saoc.co.za' }],
  ['an empty forwarded host', { 'x-forwarded-host': '' }],
];

describe('Split F3 door refusal on an unknown environment (online check-in and offline upload)', () => {
  function assertRefusedBeforeAnything(world: World, status: number, body: Rec): void {
    assert.equal(status, 503);
    assert.equal(body['success'], false);
    assert.equal(body['code'], 'unavailable');
    assert.equal(body['error'], 'Check-in failed. Please try again.');
    assert.equal(world.db.calls, 0, 'no Firestore access of any kind');
    assert.equal(world.db.txCount, 0);
    assert.equal(world.db.commits.length, 0);
    assert.equal(world.db.directWrites.length, 0, 'no audit row, no write');
    assert.equal(world.db.docsOf('checkinAttempts').size, 0);
    assert.equal(world.state.traitsFetches, 0, 'the show context is not read');
    assert.equal(world.state.testingReads.length, 0, 'the testing switch is not read');
    assert.deepEqual(world.state.unauthAudits, []);
  }

  for (const [label, headers] of UNKNOWN_HOSTS) {
    test(`online check-in from ${label}: 503, nothing read or written, no audit row`, async () => {
      const world = makeWorld();
      seedTicket(world);
      const { status, body } = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }, { ...headers });
      assertRefusedBeforeAnything(world, status, body);
      assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    });

    test(`online check-in of a TEST reference from ${label}: the same 503`, async () => {
      const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
      seedTestTicket(world);
      const { status, body } = await world.online({ bookingRef: TEST_REF, eventId: uuid(1), deviceId: 'phone-A' }, { ...headers });
      assertRefusedBeforeAnything(world, status, body);
    });

    test(`offline upload from ${label}: 503 before the body is parsed or the rate bucket is spent`, async () => {
      const world = makeWorld();
      seedTicket(world);
      const garbage = (): Request => new Request(BATCH_URL, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{not json' });
      // More requests than the upload bucket allows: if any of them counted, a live upload would be 429.
      for (let i = 0; i < 40; i++) {
        const { status, body } = await world.rawBatch(garbage());
        assertRefusedBeforeAnything(world, status, body);
      }
      const live = await world.batch(batchOf([ev()]));
      assert.equal(live.status, 200, 'the live upload is not rate limited by the refused ones');
    });
  }

  test('online check-in with no host header at all: the same 503', async () => {
    const world = makeWorld();
    seedTicket(world);
    // The world adds a forwarded host to every request; this one is built bare.
    const bare = new Request(ONLINE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }) });
    const { response } = await world.rawOnline(bare);
    assert.equal(response.status, 503);
    assert.equal(world.db.calls, 0);
  });

  test('live and beta are unchanged: the same request is not refused', async () => {
    const live = makeWorld();
    seedTicket(live);
    assert.notEqual((await live.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' })).status, 503);
    const beta = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
    seedTestTicket(beta);
    assert.equal((await beta.online({ bookingRef: TEST_REF, eventId: uuid(1), deviceId: 'phone-A' }, { 'x-forwarded-host': 'beta.saoc.co.za' })).status, 200);
  });
});

describe('Split F5 offline upload: a live ticket seen from beta (route level, real host resolver)', () => {
  const beta = { 'x-forwarded-host': 'beta.saoc.co.za' };
  const live = { 'x-forwarded-host': 'saoc.co.za' };

  test('beta host: a live-stamped real ticket is not found, audited, and never written', async () => {
    const world = makeWorld({ now: NOW_FRI });
    seedTicket(world);
    const { body } = await world.batch(batchOf([ev()]), beta);
    assert.deepEqual(results(body), [[true, 'unknown-at-sync']], 'answered exactly like a key nothing matches');
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'paid');
    assert.equal(world.db.get('tickets', 't1')?.['checkedInAt'], null);
    const audit = world.db.get('checkinAttempts', uuid(1));
    assert.equal(audit?.['conflict'], 'unknown-at-sync');
    assert.equal(audit?.['bookingRef'], null, 'the live ticket is not even named in the audit');
    const written = world.db.commits.flatMap((commit) => commit.writes.map((w) => w.path));
    assert.ok(!written.some((path) => path.startsWith('tickets/')), 'no ticket write');
  });

  test('live host: the same ticket and event are admitted (the control for the row above)', async () => {
    const world = makeWorld({ now: NOW_FRI });
    seedTicket(world);
    await world.batch(batchOf([ev()]), live);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in');
  });
});

describe('replay across environments: an event id admitted at a beta door never opens a live door for the same test ticket', () => {
  const BETA = { 'x-forwarded-host': 'beta.saoc.co.za' };

  // structuredClone drops the FakeTs prototype, so a deep compare against the live document would differ for the wrong reason.
  const snap = (doc: unknown): string => JSON.stringify(doc, (_k, v: unknown) => (v instanceof FakeTs ? v.date.toISOString() : v));

  // The stamp is either true or absent (a legacy document): both read as beta, neither is valid at a live door.
  const seedBetaTicket = (world: World, stamp: 'true' | 'missing', over: Rec = {}): void => {
    seedTicket(world, 't1', over);
    if (stamp === 'true') {
      world.db.patch('tickets', 't1', { issuedInTestMode: true });
    } else {
      world.db.seed('tickets', 't1', {
        bookingRef: REF, showId: SHOW_ID, doorKey: KEY_A, orderId: 'order-1', ticketType: 'weekend-pass', status: 'paid',
        chosenDay: null, checkIns: null, checkedInAt: null, attendeeName: 'Guest Person', attendeeEmail: 'guest.person@example.invalid',
        amount: 45000, m_payment_id: 'mp-secret-1', pf_payment_id: 'pf-secret-1', purchasedAt: new FakeTs(new Date('2027-01-01T00:00:00Z')),
        ...over,
      });
    }
  };

  for (const stamp of ['true', 'missing'] as const) {
    test(`online (stamp ${stamp}): the same booking reference and event id from a LIVE host is the test-ticket refusal, writes nothing and leaves the binding`, async () => {
      const world = makeWorld();
      seedBetaTicket(world, stamp);
      const first = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }, BETA);
      assert.equal(first.status, 200, 'a beta door admits a test ticket');
      const ticketBefore = snap(world.db.get('tickets', 't1'));
      const bindingBefore = snap(world.db.get('doorEventBindings', uuid(1)));
      const commitsBefore = world.db.commits.length;

      const replay = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
      assert.equal(replay.status, 403);
      assert.notEqual(replay.body['ok'], true);
      assert.equal(replay.body['error'], 'Test ticket — not valid for entry');
      assert.equal(replay.body['ticket'], undefined, 'no ticket detail is replayed to a live door');
      assert.equal(snap(world.db.get('tickets', 't1')), ticketBefore, 'the ticket is untouched');
      assert.equal(snap(world.db.get('doorEventBindings', uuid(1))), bindingBefore, 'the binding is as it was');
      assert.equal(world.db.commits.length, commitsBefore, 'no ticket or binding write');
    });

    test(`online control (stamp ${stamp}): the same replay from the BETA host is still the idempotent success`, async () => {
      const world = makeWorld();
      seedBetaTicket(world, stamp);
      const first = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }, BETA);
      assert.equal(first.status, 200);
      const commitsBefore = world.db.commits.length;
      const again = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }, BETA);
      assert.equal(again.status, 200);
      assert.equal(again.body['firstAdmission'], first.body['firstAdmission']);
      assert.equal(world.db.commits.length, commitsBefore, 'a replay writes nothing');
    });

    test(`offline (stamp ${stamp}): an upload from a LIVE host carrying an event id bound by a beta admission is a refusal for that ticket, never an applied or acknowledged admission`, async () => {
      const world = makeWorld();
      seedBetaTicket(world, stamp);
      const first = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }, BETA);
      assert.equal(first.status, 200);
      const ticketBefore = snap(world.db.get('tickets', 't1'));
      const bindingBefore = snap(world.db.get('doorEventBindings', uuid(1)));
      const auditBefore = snap(world.db.get('checkinAttempts', uuid(1)));

      const { status, body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
      assert.equal(status, 200);
      const [conflict] = conflicts(body);
      assert.notEqual(conflict, 'already-applied', 'a live door never acknowledges a test-ticket admission');
      assert.notEqual(conflict, null, 'and never applies one');
      // specs/offline-door-checkin/goldens/interfaces.md:182-184 puts duplicate-upload FIRST in the reconcile order and :204-212
      // defines the binding rules: an event id already spent answers duplicate-upload whatever else is wrong with the ticket
      // (a fresh event id for the same ticket answers test-at-sync, pinned by the row "a test ticket issued on beta, uploaded to the live host").
      assert.equal(conflict, 'duplicate-upload', 'an already-bound event id is a duplicate-upload with nothing applied');
      assert.equal(snap(world.db.get('tickets', 't1')), ticketBefore, 'the ticket is untouched');
      assert.equal(snap(world.db.get('doorEventBindings', uuid(1))), bindingBefore, 'the binding is as it was');
      assert.equal(snap(world.db.get('checkinAttempts', uuid(1))), auditBefore, 'the first admission audit is not rewritten');
    });
  }

  test('offline control: the same upload from the BETA host is still already-applied', async () => {
    const world = makeWorld();
    seedBetaTicket(world, 'true');
    await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }, BETA);
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]), BETA);
    assert.deepEqual(conflicts(body), ['already-applied']);
  });

  // A2: the first (beta) admission was ONLINE and its audit write never landed, so the event id is bound but not "spent" by an
  // audit document. Without a shared replay decision the live upload skips the duplicate guard, decide() refuses, and the
  // binding read turns that refusal into already-applied with a fresh audit.
  const admitOnlineWithoutAudit = async (world: World, headers: Record<string, string>): Promise<void> => {
    world.db.failDirectCreate = (collection) => collection === 'checkinAttempts';
    const first = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' }, headers);
    world.db.failDirectCreate = null;
    assert.equal(first.status, 200, 'the first admission is a success');
    assert.deepEqual(world.db.ids('checkinAttempts'), [], 'precondition: no audit document exists for the event id');
    assert.ok(world.db.get('doorEventBindings', uuid(1)), 'precondition: the event id is bound');
  };

  for (const stamp of ['true', 'missing'] as const) {
    test(`A2 (stamp ${stamp}): a test ticket admitted ONLINE at beta with no audit document, uploaded from a LIVE host, is duplicate-upload: not recorded, no audit created, nothing changed`, async () => {
      const world = makeWorld();
      seedBetaTicket(world, stamp);
      await admitOnlineWithoutAudit(world, BETA);
      const ticketBefore = snap(world.db.get('tickets', 't1'));
      const bindingBefore = snap(world.db.get('doorEventBindings', uuid(1)));
      const commitsBefore = world.db.commits.length;

      const { status, body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
      assert.equal(status, 200);
      // specs/offline-door-checkin/goldens/interfaces.md:182-184 (duplicate-upload first) and :204-212 (binding rules).
      assert.deepEqual(results(body), [[false, 'duplicate-upload']], 'an already-bound event id is a duplicate-upload, never recorded, never already-applied');
      assert.deepEqual(world.db.ids('checkinAttempts'), [], 'no audit document is created');
      assert.equal(snap(world.db.get('tickets', 't1')), ticketBefore, 'the ticket is untouched');
      assert.equal(snap(world.db.get('doorEventBindings', uuid(1))), bindingBefore, 'the binding is untouched');
      assert.equal(world.db.commits.length, commitsBefore, 'no write at all');
    });
  }

  // A4: the fix must not widen. Same environment, event id bound with no audit: still the idempotent already-applied, writing nothing.
  const sameEnvControl = (title: string, prepare: (world: World) => void, seed: (world: World) => void, headers: Record<string, string>, afterFirst?: (world: World) => void): void => {
    test(`A4 control: ${title}`, async () => {
      const world = makeWorld();
      seed(world);
      prepare(world);
      await admitOnlineWithoutAudit(world, headers);
      afterFirst?.(world);
      const ticketBefore = snap(world.db.get('tickets', 't1'));
      const bindingBefore = snap(world.db.get('doorEventBindings', uuid(1)));
      const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]), headers);
      assert.deepEqual(conflicts(body), ['already-applied']);
      assert.equal(snap(world.db.get('tickets', 't1')), ticketBefore, 'the ticket is not rewritten');
      assert.equal(snap(world.db.get('doorEventBindings', uuid(1))), bindingBefore, 'the binding is not rewritten');
      // The lost first audit is written now, recording the replay as already-applied with nothing applied (as before this fix).
      assert.equal(world.db.get('checkinAttempts', uuid(1))?.['conflict'], 'already-applied', 'the missing audit is written with the already-applied conflict');
    });
  };
  const noPrep = (): void => undefined;
  sameEnvControl('a live ticket admitted online at the live door, uploaded at the live door', noPrep, (w) => seedTicket(w), {});
  sameEnvControl('a test ticket admitted online at beta, uploaded at beta', noPrep, (w) => seedBetaTicket(w, 'true'), BETA);
  sameEnvControl('the ticket was VOIDED after the first admission: the replay is still already-applied', noPrep, (w) => seedTicket(w), {},
    (w) => w.db.patch('tickets', 't1', { voidedAt: new FakeTs(new Date('2027-09-24T13:00:00Z')) }));
  sameEnvControl('the day has passed since the first admission: the replay is still already-applied', noPrep, (w) => seedTicket(w), {},
    (w) => w.setNow('2027-09-26T10:00:00.000Z'));

  // A5: a ticket of another show whose event id is already bound. The event id is spent, so the golden's reconcile order
  // (interfaces.md:182-184, binding rules :204-212) answers duplicate-upload before any other refusal.
  test('A5: an upload of an event id bound to a ticket of another show is duplicate-upload and writes nothing', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { showId: 'other-show' });
    world.db.seed('doorEventBindings', uuid(1), { ticketPath: 'tickets/t1', day: FRI, firstAdmission: true });
    const ticketBefore = snap(world.db.get('tickets', 't1'));
    const commitsBefore = world.db.commits.length;
    const { body } = await world.batch(batchOf([ev({ eventId: uuid(1), k: KEY_A })]));
    assert.deepEqual(results(body), [[false, 'duplicate-upload']]);
    assert.equal(snap(world.db.get('tickets', 't1')), ticketBefore);
    assert.deepEqual(world.db.ids('checkinAttempts'), [], 'no audit document is created');
    assert.equal(world.db.commits.length, commitsBefore);
  });

  // Static, deliberately narrow: behaviour is pinned by the rows above; this only keeps a second replay recognition from returning.
  test('batch-process reads an event binding against a ticket path in exactly one function', () => {
    const source = readFileSync(path.join(root, 'lib/door-offline/batch-process.ts'), 'utf8');
    const sites: string[] = [];
    for (const match of source.matchAll(/readEventBinding\(\s*transaction\s*,\s*db\s*,\s*[^,]+,\s*([^)]+?)\s*\)/g)) {
      if (match[1] === "''") continue; // the "any binding is a conflict" probe with no ticket path
      const before = source.slice(0, match.index);
      const owner = [...before.matchAll(/(?:async\s+)?function\s+(\w+)/g)].pop()?.[1] ?? '(top level)';
      sites.push(owner);
    }
    assert.deepEqual(sites, ['replayStateForDoor'], 'a ticket-path binding read exists in the one shared replay function only');
  });

  test('wrong show before replay (online): a ticket of another show whose event id is already bound replays nothing', async () => {
    const world = makeWorld();
    seedTicket(world, 't1', { showId: 'other-show' });
    world.db.seed('doorEventBindings', uuid(1), { ticketPath: 'tickets/t1', day: FRI, firstAdmission: true });
    const commitsBefore = world.db.commits.length;
    const { status, body } = await world.online({ bookingRef: REF, eventId: uuid(1), deviceId: 'phone-A' });
    assert.equal(status, 403);
    assert.equal(body['error'], 'This ticket is not for this show.');
    assert.equal(body['ticket'], undefined);
    assert.equal(world.db.commits.length, commitsBefore);
  });
});

// R1-R3: the ticket itself carries the event id (checkinEventIds) but there is NO binding document and NO audit document.
// The pure reconciles recognise that replay before the environment decision (golden-pinned), so the guard is the one in
// bindEvent: no already-applied leaves processQueuedEvent for a ticket this door refuses outright.
describe('free binding: an event id the ticket carries is never already-applied for a ticket this door refuses', () => {
  const LIVE = { 'x-forwarded-host': 'saoc.co.za' };
  const BETA_HOST = { 'x-forwarded-host': 'beta.saoc.co.za' };
  const snapAll = (world: World, collection: string, id: string): string => JSON.stringify([world.db.get(collection, id), world.db.get('doorEventBindings', uuid(1))], (_k, v: unknown) => (v instanceof FakeTs ? v.date.toISOString() : v));
  const carriesEvent: Rec = {
    status: 'checked-in',
    checkedInAt: new FakeTs(new Date('2027-09-24T08:00:00Z')),
    checkIns: { [FRI]: new FakeTs(new Date('2027-09-24T08:00:00Z')) },
    checkinEventIds: { [FRI]: uuid(1) },
  };
  const seedReal = (world: World, kind: 'true' | 'missing' | 'other-show' | 'live'): void => {
    seedTicket(world, 't1', carriesEvent);
    if (kind === 'true') world.db.patch('tickets', 't1', { issuedInTestMode: true });
    if (kind === 'other-show') world.db.patch('tickets', 't1', { showId: 'another-show' });
    if (kind === 'missing') {
      world.db.seed('tickets', 't1', {
        bookingRef: REF, showId: SHOW_ID, doorKey: KEY_A, orderId: 'order-1', ticketType: 'weekend-pass', chosenDay: null,
        attendeeName: 'Guest Person', attendeeEmail: 'guest.person@example.invalid', amount: 45000, m_payment_id: 'mp-secret-1',
        pf_payment_id: 'pf-secret-1', purchasedAt: new FakeTs(new Date('2027-01-01T00:00:00Z')), ...carriesEvent,
      });
    }
  };

  for (const kind of ['true', 'missing'] as const) {
    test(`R1 (stamp ${kind}): a real test ticket carrying the event id, uploaded from a LIVE host with no binding and no audit, is duplicate-upload: recorded false, no audit, ticket untouched`, async () => {
      const world = makeWorld();
      seedReal(world, kind);
      const before = snapAll(world, 'tickets', 't1');
      const commitsBefore = world.db.commits.length;
      const { body } = await world.batch(batchOf([ev({ k: KEY_A })]), LIVE);
      assert.deepEqual(results(body), [[false, 'duplicate-upload']]);
      assert.deepEqual(world.db.ids('checkinAttempts'), [], 'no audit created');
      assert.equal(snapAll(world, 'tickets', 't1'), before, 'ticket untouched, no binding created');
      assert.equal(world.db.commits.length, commitsBefore, 'nothing written');
    });

    test(`R3 control (stamp ${kind}): the same state uploaded from the BETA host is still already-applied, audit written, ticket untouched`, async () => {
      const world = makeWorld();
      seedReal(world, kind);
      const before = snapAll(world, 'tickets', 't1');
      const { body } = await world.batch(batchOf([ev({ k: KEY_A })]), BETA_HOST);
      assert.deepEqual(results(body), [[true, 'already-applied']]);
      assert.equal(world.db.get('checkinAttempts', uuid(1))?.['conflict'], 'already-applied');
      assert.equal(snapAll(world, 'tickets', 't1'), before);
    });
  }

  test('R1 (other show): a real ticket of another show carrying the event id, no binding, no audit, is never already-applied: the reconcile order answers wrong-show-at-sync first, ticket untouched', async () => {
    const world = makeWorld();
    seedReal(world, 'other-show');
    const before = snapAll(world, 'tickets', 't1');
    const { body } = await world.batch(batchOf([ev({ k: KEY_A })]), LIVE);
    assert.notDeepEqual(conflicts(body), ['already-applied']);
    assert.deepEqual(conflicts(body), ['wrong-show-at-sync'], 'reconcile.ts decideTicket tests the show before the carried event id');
    assert.equal(snapAll(world, 'tickets', 't1'), before);
    assert.equal(world.db.get('tickets', 't1')?.['status'], 'checked-in');
  });

  test('R3 control (live ticket): a live ticket carrying the event id on a live host is still already-applied (B5)', async () => {
    const world = makeWorld();
    seedReal(world, 'live');
    const { body } = await world.batch(batchOf([ev({ k: KEY_A })]), LIVE);
    assert.deepEqual(results(body), [[true, 'already-applied']]);
  });

  const seedCarryingTestTicket = (world: World): void =>
    seedTestTicket(world, { status: 'checked-in', checkedInAt: new FakeTs(new Date('2027-06-10T08:00:00Z')), checkIns: { '2027-06-10': new FakeTs(new Date('2027-06-10T08:00:00Z')) }, checkinEventIds: { '2027-06-10': uuid(1) } });
  const testBatchOf = (): Rec => batchOf([ev({ k: KEY_T, deviceScannedAt: '2027-06-10T10:00:00.000Z', stampAt: '2027-06-10T09:30:00.000Z', day: '2027-06-10' })]);

  test('R2: a beta door-test ticket carrying the event id, uploaded from LIVE with testing on, no binding and no audit, is duplicate-upload: recorded false, no audit, ticket untouched', async () => {
    const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
    seedCarryingTestTicket(world);
    const before = snapAll(world, 'doorTestTickets', 'tt1');
    const commitsBefore = world.db.commits.length;
    const { body } = await world.batch(testBatchOf(), LIVE);
    assert.deepEqual(results(body), [[false, 'duplicate-upload']]);
    assert.deepEqual(world.db.ids('doorTestAttempts'), [], 'no audit created');
    assert.deepEqual(world.db.ids('checkinAttempts'), []);
    assert.equal(snapAll(world, 'doorTestTickets', 'tt1'), before);
    assert.equal(world.db.commits.length, commitsBefore);
  });

  test('R3 control: the same door-test state uploaded from the ticket\'s OWN environment (beta) is still already-applied', async () => {
    const world = makeWorld({ now: '2027-06-10T12:00:00.000Z', testing: TESTING_JUNE });
    seedCarryingTestTicket(world);
    const before = snapAll(world, 'doorTestTickets', 'tt1');
    const { body } = await world.batch(testBatchOf(), BETA_HOST);
    assert.deepEqual(results(body), [[true, 'already-applied']]);
    assert.equal(snapAll(world, 'doorTestTickets', 'tt1'), before);
  });
});
