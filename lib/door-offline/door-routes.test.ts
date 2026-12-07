/**
 * Door plan route acceptance rows (contract A8), F4 block: GET /api/admin/door/manifest, rows M1-M14.
 * Written by the test author, not the dev. Source:
 * .agent/memory/project/specs/offline-door-checkin/goldens/route-behaviour.md (M1-M15; M15 is the
 * F2 testing switch and is added by that feature's block). F5 (B1-B11, C1-C3) and F6 (V1-V4) append
 * their own `describe` blocks below; do not edit this one from those branches.
 *
 * Pattern: real source transpiled in memory and run in a vm with only named modules loadable, an
 * in-memory fake Firestore, a fake session and a pinned clock. No server, network, build or
 * browser. Keys are checked against an independent node:crypto PBKDF2 oracle, not the module under
 * test. Run: pnpm exec tsx --test lib/door-offline/door-routes.test.ts
 */
import assert from 'node:assert/strict';
import { pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import tsc from 'typescript';

const root = path.resolve(__dirname, '../..');

type Json = Record<string, unknown>;

const ALLOWED = new Set([
  'app/api/admin/door/manifest/route.ts',
  'lib/door-offline/door-key.ts', 'lib/door-offline/manifest-build.ts',
  'lib/door-offline/manifest-entry.ts', 'lib/door-offline/manifest-store.ts',
  // list-stamp: the HMAC over serverNow the route returns (node:crypto only, no I/O). The two rate
  // modules are the project's existing in-memory sliding-window limiter the route uses per uid;
  // resend-rate-limit is their pure decision function. None of the three reads or writes anything
  // outside the process, so loading them adds no network, Firestore or server surface to the harness.
  'lib/door-offline/manifest-testing.ts', 'lib/checkin-testing/switch.ts', 'lib/door-offline/list-stamp.ts', 'lib/newsletter-rate-limit.ts', 'lib/newsletter-rate-store.ts',
  'lib/resend-rate-limit.ts',
  'lib/booking-ref-normalize.ts', 'lib/deploy-env.ts', 'lib/checkin-testing/env.ts', 'lib/fixture-route-guard.ts', 'lib/show-days.ts',
  'lib/admin-capability-gate.ts', 'lib/admin-request-guard.ts', 'lib/site-hosts.ts',
  'lib/checkin-context.ts', 'lib/checkin-day-policy.ts', 'lib/checkin-test-ticket-guard.ts',
  'lib/tickets-constants.ts', 'sanity/queries.ts',
  // Only to prove the manifest route refuses exactly as the existing door route does.
  'app/api/admin/checkin/route.ts', 'lib/checkin.ts', 'lib/booking-ref.ts', 'lib/checkin-audit.ts',
  'lib/admin-json-body.ts', 'components/admin/DoorResultBanner.tsx',
  // Imported by lib/checkin.ts on the offline-batch branch: a pure write-shape builder (only Timestamp, which is faked, and sastDay).
  'lib/door-offline/admit-write.ts',
  // Also imported by the combined checkin route: pure id/outcome parsers (only imports the allowed checkin-audit).
  'lib/door-offline/offline-audit.ts',
]);

const THU = '2027-09-23';
const FRI = '2027-09-24';
const SUN = '2027-09-26';
// 23-26 Sept 2027 in SAST: Thursday 00:00 to Sunday 23:59:59.
const WINDOW = { startDate: new Date('2027-09-22T22:00:00.000Z'), endDate: new Date('2027-09-26T21:59:59.000Z') };
const FRI_10_SAST = '2027-09-24T08:00:00.000Z';

// ---------------------------------------------------------------------------------------------
// Fake Firestore (admin SDK subset the manifest store uses) and pinned clock.
// ---------------------------------------------------------------------------------------------

class FakeTimestamp {
  constructor(readonly ms: number) {}
  toDate(): Date { return new Date(this.ms); }
  static fromDate(date: Date): FakeTimestamp { return new FakeTimestamp(date.getTime()); }
}
const ts = (iso: string): FakeTimestamp => new FakeTimestamp(new Date(iso).getTime());
const SERVER_TIMESTAMP = Object.freeze({ sentinel: 'serverTimestamp' });

interface Fake {
  /** Runs once, just before the next ticket query reads (so after the config read: a change landing in between). */
  beforeTicketRead?: () => void;
  noConfigReadTime?: boolean;
  tickets: Map<string, Json>;
  config: Json | null;
  /** Every Firestore access (a collection() call) the request made. */
  accesses: number;
  doorKeyWrites: { id: string; doorKey: unknown }[];
  configCreates: Json[];
  clock: { now: number };
  audits: Json[];
  /** The list-stamp HMAC key document's hex value, null until created. */
  stampKey: string | null;
  stampKeyCreates: number;
  /** Every audit input or record, serialised in full (the key must be in none of them). */
  auditRaw: string[];
  /** Ticket documents returned by any query (a read budget meter). */
  ticketReads: number;
  /** Every console call the module code made, stringified. */
  logs: string[];
  /** doorTestTickets documents, by id (row M15). */
  testTickets: Map<string, Json>;
  /** doorTestTickets documents the request read. */
  testTicketReads: number;
}

function newFake(now: string): Fake {
  return { tickets: new Map(), config: null, accesses: 0, doorKeyWrites: [], configCreates: [], clock: { now: new Date(now).getTime() }, audits: [], stampKey: null, stampKeyCreates: 0, auditRaw: [], ticketReads: 0, logs: [], testTickets: new Map(), testTicketReads: 0 };
}

/** A fake whose doorConfig already exists and was last changed an hour ago, so cursors issued now are newer than it. */
function newPrimed(now: string): Fake {
  const fake = newFake(now);
  fake.config = { salt: '5'.repeat(32), iterations: 10_000, createdAt: ts('2027-09-24T07:00:00Z'), paramsChangedAt: ts('2027-09-24T07:00:00Z') };
  return fake;
}

function fakeDb(fake: Fake): Json {
  /** serverTimestamp() sentinels become the fake clock at write time, like Firestore. */
  const resolveSentinels = (data: Json): Json => Object.fromEntries(
    Object.entries(data).map(([k, v]) => [k, v === SERVER_TIMESTAMP ? new FakeTimestamp(fake.clock.now) : v]));
  const query = (filters: ((data: Json) => boolean)[]): Json => ({
    where: (field: string, op: string, value: unknown) => {
      assert.ok(op === '==' || op === '>', `unexpected operator ${op}`);
      const test = (data: Json): boolean => {
        const actual = data[field];
        if (op === '==') return actual === value;
        return actual instanceof FakeTimestamp && value instanceof FakeTimestamp && actual.ms > value.ms;
      };
      return query([...filters, test]);
    },
    get: async () => {
      const hook = fake.beforeTicketRead;
      fake.beforeTicketRead = undefined;
      hook?.();
      const docs = [...fake.tickets.entries()].filter(([, data]) => filters.every((f) => f(data))).map(([id, data]) => ({ id, data: () => data }));
      fake.ticketReads += docs.length;
      return { docs, readTime: new FakeTimestamp(fake.clock.now) };
    },
  });
  return {
    collection: (name: string) => {
      fake.accesses += 1;
      if (name === 'tickets') return { ...query([]), doc: (id: string) => ({ ticketId: id }) };
      if (name === 'doorTestTickets') {
        const testQuery = (filters: ((data: Json) => boolean)[], page: { size: number; after: string | null } = { size: Infinity, after: null }): Json => ({
          where: (field: string, _op: string, value: unknown) => testQuery([...filters, (data) => data[field] === value], page),
          orderBy: () => testQuery(filters, page),
          startAfter: (id: string) => testQuery(filters, { ...page, after: id }),
          limit: (size: number) => testQuery(filters, { ...page, size }),
          get: async () => {
            const docs = [...fake.testTickets.entries()]
              .filter(([, data]) => filters.every((f) => f(data)))
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .filter(([id]) => page.after === null || id > page.after)
              .slice(0, page.size)
              .map(([id, data]) => ({ id, data: () => data }));
            fake.testTicketReads += docs.length;
            return { docs };
          },
        });
        return { ...testQuery([]), doc: (id: string) => ({ update: async (patch: Json) => { Object.assign(fake.testTickets.get(id) ?? {}, patch); } }) };
      }
      if (name === 'doorStampKeys') return { doc: (id: string) => ({ stampKeyFor: id }) };
      assert.equal(name, 'doorConfig', `unexpected collection ${name}`);
      return {
        doc: () => ({
          get: async () => {
            const read = fake.config === null ? undefined : { ...fake.config }; // what the read saw, whatever changes after it
            const snapshot = { exists: fake.config !== null, data: () => read, readTime: fake.noConfigReadTime ? undefined : new FakeTimestamp(fake.clock.now) };
            return snapshot;
          },
          create: async (data: Json) => {
            if (fake.config !== null) throw Object.assign(new Error('exists'), { code: 6 });
            fake.config = resolveSentinels(data);
            fake.configCreates.push(data);
          },
        }),
      };
    },
    // create-if-absent with retry: a transaction that lost the race re-runs and sees the winner's key.
    runTransaction: async (run: (tx: Json) => Promise<unknown>) => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const creates: Json[] = [];
        const tx = {
          get: async () => {
            await Promise.resolve(); // yield, so two concurrent callers both read before either commits
            return { exists: fake.stampKey !== null, get: (field: string) => (field === 'key' ? fake.stampKey ?? undefined : undefined) };
          },
          create: (_ref: unknown, data: Json) => { creates.push(data); },
        };
        const result = await run(tx);
        if (creates.length === 0) return result;
        if (fake.stampKey !== null) continue;
        fake.stampKey = String(creates[0]?.['key']);
        fake.stampKeyCreates += 1;
        return result;
      }
      throw new Error('transaction kept conflicting');
    },
    batch: () => {
      const ops: { id: string; patch: Json }[] = [];
      return {
        update: (ref: { ticketId: string }, patch: Json) => { ops.push({ id: ref.ticketId, patch }); },
        commit: async () => {
          for (const { id, patch } of ops) {
            const data = fake.tickets.get(id);
            assert.ok(data, `update of unknown ticket ${id}`);
            Object.assign(data, resolveSentinels(patch));
            fake.doorKeyWrites.push({ id, doorKey: patch['doorKey'] });
          }
        },
      };
    },
  };
}

/** The vm's `Date`: `new Date()` and `Date.now()` return the fake clock; everything else is real. */
function pinnedDate(clock: { now: number }): DateConstructor {
  class PinnedDate extends Date {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(clock.now);
      else super(...(args as [number])); // test double: forwards whatever the module under test passes
    }
    static now(): number { return clock.now; }
    static [Symbol.hasInstance](value: unknown): boolean { return Object.prototype.toString.call(value) === '[object Date]'; }
  }
  return PinnedDate as unknown as DateConstructor; // a Date subclass standing in for the global Date
}

interface Options {
  fake: Fake;
  session?: Json;
  /** capabilities the signed-in token holds */
  roles?: string[];
  traits?: unknown[];
  windowFails?: boolean;
  /** Mutable signed-in uid, so one loader (one set of rate counters) can serve several accounts. */
  uidRef?: { uid: string };
  /** The environment the strict host resolver reports for the request; the default is the live site. */
  hostEnv?: 'live' | 'beta' | 'local' | 'unknown';
  /** The testing period the resolver reports for every environment; default none (testing off). */
  testingState?: { on: boolean; startedAt: Date; endsAt: Date } | null;
}

function makeLoader({ fake, session, roles = ['scan-checkin'], traits = [], windowFails = false, uidRef, hostEnv = 'live', testingState = null }: Options): (relative: string) => Json {
  const cache = new Map<string, { exports: Json }>();
  const nodeRequire = require;
  const db = fakeDb(fake);
  const PinnedDate = pinnedDate(fake.clock);
  const decodedToken = { get uid() { return uidRef?.uid ?? 'staff-uid'; }, roles };
  const stubs: Record<string, unknown> = {
    'firebase-admin/firestore': {
      getFirestore: () => db, Timestamp: FakeTimestamp, FieldValue: { serverTimestamp: () => SERVER_TIMESTAMP },
    },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    // The request's environment, from the strict host resolver; the default rows run as the live site.
    '@/lib/request-deploy-env': { hostContextOfHeaders: () => ({ env: hostEnv }) },
    '@/lib/admin-auth': {
      getAdminSession: async () => session ?? { ok: true, decodedToken },
      isAdminToken: () => true,
      hasCapability: (token: { roles?: string[] }, _show: string, capability: string) => (token.roles ?? []).includes(capability),
    },
    // Stubbed, not allowed: on the door-test branch this module reads next/headers and the Firestore-backed
    // switch resolver, so it is not pure. The manifest tests run with check-in testing off (the real default).
    '@/lib/checkin-testing/request': { checkinTestingOnForCapability: async () => false, checkinTestingOnForRequest: async () => false, deployEnvForHeaders: () => hostEnv },
    // The door-test audit and test check-in write to Firestore; outside this harness, so they throw if reached.
    '@/lib/checkin-testing/test-audit': { recordDoorTestAttempt: async () => { throw new Error('door-test audit is outside this harness'); } },
    '@/lib/checkin-testing/test-checkin': { checkInTestTicket: async () => { throw new Error('door-test path is outside this harness'); } },
    '@/lib/door-offline/attempt-store': { createAttemptWithId: async () => { throw new Error('attempt store is outside this harness'); } },
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({ addCheckinAttempt: async (record: unknown) => { fake.auditRaw.push(JSON.stringify(record)); return { id: 'audit' }; } }) },
    '@/lib/checkin-unauth-audit': { auditNotAuthorizedAttempt: async (input: Json) => { fake.audits.push({ error: input['error'] }); fake.auditRaw.push(JSON.stringify(input)); return true; } },
    '@/lib/show-window-lookup': {
      resolveShowWindowLookup: async () => () => WINDOW,
      resolveShowWindowLookupStrict: async () => {
        if (windowFails) throw new Error('show window unavailable on a cold cache');
        return () => WINDOW;
      },
    },
    '@/lib/checkin-testing/resolve': { getCheckinTestingState: async () => testingState },
    'node:crypto': nodeRequire('node:crypto'),
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    'react/jsx-runtime': nodeRequire('react/jsx-runtime'),
    '@/sanity/lib/client': { client: { fetch: async () => traits } },
    '../sanity/lib/client': { client: null },
    '../sanity/queries': {},
    'next-sanity': { defineQuery: (query: string) => query },
  };
  function loadModule(relative: string): Json {
    assert.ok(ALLOWED.has(relative), `Unapproved module: ${relative}`);
    const hit = cache.get(relative);
    if (hit) return hit.exports;
    const loaded = { exports: {} as Json };
    cache.set(relative, loaded);
    const source = readFileSync(path.join(root, relative), 'utf8');
    const code = tsc.transpileModule(source, { compilerOptions: { module: tsc.ModuleKind.CommonJS, target: tsc.ScriptTarget.ES2022, jsx: tsc.JsxEmit.ReactJSX } }).outputText;
    const resolve = (name: string): unknown => {
      if (name === '@/sanity/queries') return loadModule('sanity/queries.ts');
      if (Object.hasOwn(stubs, name)) return stubs[name];
      let target = name.startsWith('@/') ? name.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!/\.tsx?$/.test(target)) target += '.ts';
      return loadModule(target);
    };
    vm.runInNewContext(code, {
      module: loaded, exports: loaded.exports, require: resolve, console: Object.fromEntries(['log', 'info', 'debug', 'warn', 'error'].map((m) => [m, (...args: unknown[]) => { fake.logs.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack ?? ''}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); }])),
      Date: PinnedDate, process: { env: { NODE_ENV: 'test', K_SERVICE: 'hosted-harness' } }, URL, TextEncoder, Uint8Array, Buffer, crypto: globalThis.crypto,
    }, { filename: relative, timeout: 20_000 });
    return loaded.exports;
  }
  return loadModule;
}

type Handler = (request: Request) => Promise<Response>;

/** One loader for many requests: the route's per-instance rate counters live in the loaded module. */
function makeRoute(options: Options): (query?: string) => Promise<{ response: Response; body: Json; text: string }> {
  const route = makeLoader(options)('app/api/admin/door/manifest/route.ts') as { GET: Handler };
  return async (query = '') => {
    const response = await route.GET(new Request(`http://fixture.invalid/api/admin/door/manifest${query}`, { method: 'GET' }));
    const text = await response.text();
    return { response, body: JSON.parse(text) as Json, text };
  };
}

async function getManifest(options: Options, query = '', headers: Record<string, string> = {}): Promise<{ response: Response; body: Json; text: string }> {
  const load = makeLoader(options);
  const route = load('app/api/admin/door/manifest/route.ts') as { GET: Handler };
  const response = await route.GET(new Request(`http://fixture.invalid/api/admin/door/manifest${query}`, { method: 'GET', headers }));
  const text = await response.text();
  return { response, body: JSON.parse(text) as Json, text };
}

// ---------------------------------------------------------------------------------------------
// Fixtures. Every field a phone must never receive carries a unique marker string.
// ---------------------------------------------------------------------------------------------

const SHOW_ID = 'nationalShow';
const ref = (n: number): string => `SAOC-2027-${String(n).padStart(12, '0')}`;
const PII = {
  attendeeName: 'Zelda Quillfeather', attendeeEmail: 'zelda.quillfeather@example.invalid',
  buyerName: 'Orson Blackwood', buyerEmail: 'orson.blackwood@example.invalid', phone: '+27821234567',
  orderId: 'order-MARKER-77', amount: 123456,
};

function ticket(n: number, patch: Json = {}): Json {
  const bookingRef = ref(n);
  return {
    bookingRef, m_payment_id: bookingRef, showId: SHOW_ID, ticketType: 'vip', status: 'paid', chosenDay: null,
    purchasedAt: ts('2027-01-01T00:00:00Z'), checkedInAt: null, issuedInTestMode: false, ...PII, ...patch,
  };
}

/** paid 1, checked-in 2, void 3, test 7, untagged 8 are stored; 4 reserved, 5 other show, 6 legacy are not. */
function seed(fake: Fake): void {
  fake.tickets.set('t1', ticket(1));
  fake.tickets.set('t2', ticket(2, { status: 'checked-in', checkedInAt: ts('2027-09-23T08:00:00Z'), checkIns: { [THU]: ts('2027-09-23T08:00:00Z') } }));
  fake.tickets.set('t3', ticket(3, { status: 'refunded' }));
  fake.tickets.set('t4', ticket(4, { status: 'reserved' }));
  fake.tickets.set('t5', ticket(5, { showId: 'other-show' }));
  fake.tickets.set('t6', ticket(6, { bookingRef: '123456', m_payment_id: '123456' }));
  fake.tickets.set('t7', ticket(7, { issuedInTestMode: true }));
  const untagged = ticket(8);
  delete untagged['issuedInTestMode'];
  fake.tickets.set('t8', untagged);
}
const STORED_REFS = [1, 2, 3, 7, 8].map(ref);
const NOT_STORED_REFS = [4, 5, 6].map(ref).concat('123456');

function oracleKey(reference: string, saltHex: string, iterations: number): string {
  return pbkdf2Sync(reference, Buffer.from(saltHex, 'hex'), iterations, 32, 'sha256').toString('hex');
}

function entriesOf(body: Json): Json[] { return body['entries'] as Json[]; }

describe('F4 door list download (M1-M14)', () => {
  test('M1: no session or an invalid session is 401, with no Firestore access and no list', async () => {
    for (const reason of ['no-session', 'invalid-session']) {
      const fake = newFake(FRI_10_SAST);
      seed(fake);
      const { response, body, text } = await getManifest({ fake, session: { ok: false, reason } });
      assert.equal(response.status, 401, reason);
      assert.deepEqual(body, { success: false, code: 'not-authorized', error: 'Unauthorized' }, reason);
      assert.equal(fake.accesses, 0, `${reason}: no Firestore read or write`);
      assert.equal(fake.config, null);
      assert.ok(!text.includes('entries'), 'no list in a refusal');
      assert.deepEqual(fake.audits, [{ error: 'Unauthorized' }], 'refusals are audited like the check-in route');
    }
  });

  test('M1b: any other session failure is the same 403 as the existing door route', async () => {
    const fake = newFake(FRI_10_SAST);
    const { response, body } = await getManifest({ fake, session: { ok: false, reason: 'not-admin' } });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { success: false, code: 'not-authorized', error: 'Forbidden' });
    assert.equal(fake.accesses, 0);
  });

  test('M2: a signed-in admin without scan-checkin is 403 and nothing is read or written', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { response, body } = await getManifest({ fake, roles: ['view-reports'] });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { success: false, code: 'not-authorized', error: 'Forbidden' });
    assert.equal(fake.accesses, 0);
    assert.equal(fake.config, null);
    assert.equal(fake.doorKeyWrites.length, 0);
  });

  test('M2b: the refusals are byte-for-byte the existing POST /api/admin/checkin refusals (same gate)', async () => {
    const cases: { options: Partial<Options>; label: string }[] = [
      { options: { session: { ok: false, reason: 'no-session' } }, label: 'no session' },
      { options: { session: { ok: false, reason: 'unverified-email' } }, label: 'unverified' },
      { options: { roles: ['view-reports'] }, label: 'wrong tier' },
    ];
    for (const { options, label } of cases) {
      const manifest = await getManifest({ fake: newFake(FRI_10_SAST), ...options });
      const load = makeLoader({ fake: newFake(FRI_10_SAST), ...options });
      const checkin = await (load('app/api/admin/checkin/route.ts') as { POST: Handler }).POST(
        new Request('http://fixture.invalid/api/admin/checkin', { method: 'POST', body: JSON.stringify({ bookingRef: 'x' }) }));
      assert.equal(manifest.response.status, checkin.status, label);
      assert.deepEqual(manifest.body, await checkin.json(), label);
    }
  });

  test('M3: a cross-site GET is refused 403 before auth or any read (the read variant of the guard)', async () => {
    // The row names refuseCrossSiteAdminRequest, which lets every GET through (GUARDED_METHODS), so the
    // behaviour under test is the refusal itself, not the function name.
    const refusedHeaders: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }, { origin: 'null' },
    ];
    for (const headers of refusedHeaders) {
      const fake = newFake(FRI_10_SAST);
      seed(fake);
      const { response, body } = await getManifest({ fake }, '', headers);
      assert.equal(response.status, 403, JSON.stringify(headers));
      assert.deepEqual(body, { error: 'Forbidden' });
      assert.match(response.headers.get('cache-control') ?? '', /no-store/);
      assert.equal(fake.accesses, 0, 'no read');
      assert.equal(fake.audits.length, 0, 'refused before the session is even consulted');
    }
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    assert.equal((await getManifest({ fake }, '', { 'sec-fetch-site': 'same-origin' })).response.status, 200, 'same-origin passes');
    assert.equal((await getManifest({ fake: newFake(FRI_10_SAST) })).response.status, 200, 'a non-browser client with neither header passes, as for the write routes');
  });

  test('M4: door-staff in the show window, no since: full list, every paid, checked-in and void ticket once, nothing else', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { response, body } = await getManifest({ fake, hostEnv: 'live' });
    assert.equal(response.status, 200);
    assert.equal(body['schema'], 'door-manifest/v1');
    assert.equal(body['full'], true);
    assert.equal(body['showId'], SHOW_ID);
    const entries = entriesOf(body);
    const salt = body['salt'] as string;
    const expected = STORED_REFS.map((r) => oracleKey(r, salt, 10_000));
    assert.deepEqual(entries.map((e) => e['k']).sort(), [...expected].sort(), 'exactly the stored tickets, each once, with the oracle PBKDF2 key');
    assert.equal(new Set(entries.map((e) => e['k'])).size, entries.length);
    const byKey = new Map(entries.map((e) => [e['k'], e]));
    assert.equal(byKey.get(oracleKey(ref(1), salt, 10_000))?.['s'], 'paid');
    assert.equal(byKey.get(oracleKey(ref(2), salt, 10_000))?.['s'], 'checked-in');
    assert.deepEqual(byKey.get(oracleKey(ref(2), salt, 10_000))?.['c'], [THU]);
    assert.equal(byKey.get(oracleKey(ref(3), salt, 10_000))?.['s'], 'void');
    assert.equal(body['liveMode'], true);
    assert.equal(body['uid'], 'staff-uid');
    assert.equal(body['testing'], null);
  });

  test('M5: no name, e-mail, phone, buyer, order, payment, amount or booking reference anywhere in the response', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { body, text } = await getManifest({ fake });
    for (const marker of [...Object.values(PII).map(String), ...STORED_REFS, ...NOT_STORED_REFS, 'SAOC-2027', '0000000000', 'attendee', 'buyer', 'orderId', 'm_payment_id', 'bookingRef', 'amount', 'phone']) {
      assert.ok(!text.includes(marker), `response leaks ${marker}`);
    }
    // Entries are exactly the spec's six fields (z is F2's and absent without testing), nothing more.
    for (const entry of entriesOf(body)) {
      assert.deepEqual(Object.keys(entry).sort(), ['c', 'd', 'k', 's', 't', 'x']);
      assert.match(entry['k'] as string, /^[0-9a-f]{64}$/);
    }
    assert.deepEqual(Object.keys(body).sort(), [
      'complete', 'cursor', 'daySelectionTypes', 'entries', 'excludedDaysByType', 'full', 'grantExpiresAt', 'iterations',
      'listStamp', 'liveMode', 'pending', 'salt', 'schema', 'serverNow', 'showId', 'testing', 'typeTitles', 'uid', 'window',
    ]);
  });

  test('M5b: a test-mode or untagged ticket is never admittable from a real-show list', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { body } = await getManifest({ fake, hostEnv: 'live' });
    const salt = body['salt'] as string;
    const byKey = new Map(entriesOf(body).map((e) => [e['k'], e]));
    assert.equal(byKey.get(oracleKey(ref(7), salt, 10_000))?.['x'], true, 'issuedInTestMode true');
    assert.equal(byKey.get(oracleKey(ref(8), salt, 10_000))?.['x'], true, 'untagged legacy document');
    assert.equal(byKey.get(oracleKey(ref(1), salt, 10_000))?.['x'], false, 'a real ticket stays admittable');
    assert.ok(entriesOf(body).every((e) => e['z'] === undefined), 'no door-test entries outside a testing window');
  });

  test('M6: the response is private and no-store, on success and on every refusal', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const ok = await getManifest({ fake });
    assert.match(ok.response.headers.get('cache-control') ?? '', /no-store/);
    assert.match(ok.response.headers.get('cache-control') ?? '', /private/);
    for (const options of [{ session: { ok: false, reason: 'no-session' } }, { roles: ['x'] }, { windowFails: true }]) {
      const refused = await getManifest({ fake: newFake(FRI_10_SAST), ...options });
      assert.match(refused.response.headers.get('cache-control') ?? '', /no-store/, JSON.stringify(options));
    }
  });

  test('M7: each ticket without a doorKey gets one written once; a second call writes none', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const first = await getManifest({ fake });
    const salt = first.body['salt'] as string;
    assert.deepEqual(fake.doorKeyWrites.map((w) => w.id).sort(), ['t1', 't2', 't3', 't7', 't8'], 'only stored tickets are backfilled');
    for (const write of fake.doorKeyWrites) {
      const data = fake.tickets.get(write.id) as Json;
      assert.equal(write.doorKey, oracleKey(data['bookingRef'] as string, salt, 10_000));
    }
    for (const id of ['t4', 't5', 't6']) assert.equal(fake.tickets.get(id)?.['doorKey'], undefined, `${id} is not keyed`);
    const writesAfterFirst = fake.doorKeyWrites.length;
    const second = await getManifest({ fake });
    assert.equal(fake.doorKeyWrites.length, writesAfterFirst, 'no second write');
    assert.deepEqual(entriesOf(second.body).map((e) => e['k']).sort(), entriesOf(first.body).map((e) => e['k']).sort());
  });

  test('M7b: a stored doorKey that is not 64 lowercase hex is recomputed, not trusted', async () => {
    const fake = newFake(FRI_10_SAST);
    fake.tickets.set('t1', ticket(1, { doorKey: 'not-a-key' }));
    const { body } = await getManifest({ fake });
    assert.equal(entriesOf(body)[0]?.['k'], oracleKey(ref(1), body['salt'] as string, 10_000));
    assert.equal(fake.doorKeyWrites.length, 1);
  });

  test('M8: doorConfig is created with a 32-hex salt and 10000 iterations; a second call reuses it', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    assert.equal(fake.config, null);
    const first = await getManifest({ fake });
    assert.match(String(fake.config?.['salt']), /^[0-9a-f]{32}$/);
    assert.equal(fake.config?.['iterations'], 10_000);
    assert.equal(first.body['salt'], fake.config?.['salt']);
    assert.equal(first.body['iterations'], 10_000);
    const second = await getManifest({ fake });
    assert.equal(fake.configCreates.length, 1, 'created once');
    assert.equal(second.body['salt'], first.body['salt']);
  });

  test('M9: a delta from a full-list cursor holds exactly the ticket admitted online since, with its new day in c', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const full = await getManifest({ fake });
    const cursor = full.body['cursor'] as string;
    assert.equal(cursor, FRI_10_SAST);
    // lib/checkin.ts admits ticket 1 and stamps doorUpdatedAt from the server clock, one minute later.
    fake.clock.now += 60_000;
    Object.assign(fake.tickets.get('t1') as Json, {
      status: 'checked-in', checkedInAt: ts('2027-09-24T08:00:30Z'),
      checkIns: { [FRI]: ts('2027-09-24T08:00:30Z') }, doorUpdatedAt: ts('2027-09-24T08:00:30Z'),
    });
    const delta = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(delta.body['full'], false);
    const entries = entriesOf(delta.body);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.['k'], oracleKey(ref(1), delta.body['salt'] as string, 10_000));
    assert.equal(entries[0]?.['s'], 'checked-in');
    assert.deepEqual(entries[0]?.['c'], [FRI]);
    assert.equal(delta.body['cursor'], '2027-09-24T08:01:00.000Z', 'the new cursor is the server read time');
  });

  test('M10: a reservation that settles with purchasedAt 2 minutes before the cursor still reaches the delta', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const cursor = (await getManifest({ fake })).body['cursor'] as string;
    fake.clock.now += 60_000;
    fake.tickets.set('t9', ticket(9, { purchasedAt: ts('2027-09-24T07:58:00Z') }));
    fake.tickets.set('t10', ticket(10, { purchasedAt: ts('2027-09-24T07:54:00Z') })); // outside the 5 minute overlap
    const delta = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(delta.body['full'], false);
    const keys = entriesOf(delta.body).map((e) => e['k']);
    assert.deepEqual(keys, [oracleKey(ref(9), delta.body['salt'] as string, 10_000)]);
  });

  test('M11: a cursor from before the current SAST day, a future, unparseable or empty cursor all get the full list', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    // Parameters older than every cursor below, so only the cursor rules decide full or delta here.
    fake.config = { salt: '1'.repeat(32), iterations: 10_000, paramsChangedAt: ts('2027-09-01T00:00:00Z') };
    const cases: [string, boolean][] = [
      ['2027-09-23T08:00:00.000Z', true], // yesterday
      ['2027-09-23T21:59:59.999Z', true], // one millisecond before SAST midnight
      ['2027-09-23T22:00:00.000Z', false], // exactly SAST midnight: today
      ['2027-09-24T08:00:00.001Z', true], // after the server's own clock
      ['garbage', true],
      ['', true],
    ];
    for (const [since, full] of cases) {
      const { body } = await getManifest({ fake }, `?since=${encodeURIComponent(since)}`);
      assert.equal(body['full'], full, `since=${since}`);
    }
    assert.equal((await getManifest({ fake })).body['full'], true, 'absent');
  });

  test('M12: when the show-window source throws on a cold cache the answer is 503 and nothing is created or written', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { response, body } = await getManifest({ fake, windowFails: true });
    assert.equal(response.status, 503);
    assert.equal(body['success'], false);
    assert.equal(body['code'], 'unavailable');
    assert.equal(fake.accesses, 0, 'no ticket read, no doorConfig read or create');
    assert.equal(fake.config, null);
    assert.equal(fake.doorKeyWrites.length, 0);
    assert.ok(!('entries' in body));
  });

  test('M13: grantExpiresAt is min(serverNow + 12 h, the next 02:00 SAST)', async () => {
    const rows: [string, string][] = [
      ['2027-09-24T08:00:00.000Z', '2027-09-24T20:00:00.000Z'], // 10:00 SAST: twelve hours is sooner
      ['2027-09-24T15:00:00.000Z', '2027-09-25T00:00:00.000Z'], // 17:00 SAST: 02:00 SAST comes first
      ['2027-09-24T23:30:00.000Z', '2027-09-25T00:00:00.000Z'], // 01:30 SAST: thirty minutes
      ['2027-09-25T00:00:00.000Z', '2027-09-25T12:00:00.000Z'], // exactly 02:00 SAST: strictly after, so twelve hours
      ['2027-09-24T11:59:59.000Z', '2027-09-25T00:00:00.000Z'], // 13:59:59 SAST: cutoff 02:00 is 12h00m01s on, twelve hours is 23:59:59Z
    ];
    for (const [now, expected] of rows) {
      const fake = newFake(now);
      const { body } = await getManifest({ fake });
      const want = rows.find((r) => r[0] === now)?.[1];
      assert.equal(body['serverNow'], now);
      // The last row's twelve hours (23:59:59Z) is one second before the cutoff (00:00Z): twelve hours wins.
      assert.equal(body['grantExpiresAt'], now === '2027-09-24T11:59:59.000Z' ? '2027-09-24T23:59:59.000Z' : want, `now=${now}`);
      assert.equal(expected, want);
    }
  });

  test('M14: the body carries excludedDaysByType and daySelectionTypes from the same context the online door reads', async () => {
    const fake = newFake(FRI_10_SAST);
    const traits = [
      { slug: 'vip', requiresDaySelection: false, excludedDays: [THU, FRI] },
      { slug: 'day-visitor', requiresDaySelection: true },
      { slug: 'field-trip', requiresDaySelection: false },
    ];
    const { body } = await getManifest({ fake, traits });
    assert.deepEqual(JSON.parse(JSON.stringify(body['excludedDaysByType'])), { vip: [THU, FRI] });
    assert.ok((body['daySelectionTypes'] as string[]).includes('day-visitor'));
    assert.deepEqual(body['window'], { startDate: WINDOW.startDate.toISOString(), endDate: WINDOW.endDate.toISOString() });
    assert.equal(SUN, '2027-09-26');
  });
});

describe('F4 bounded derivation, key parameters, injected testing (M16, P1, M18)', () => {
  const MAX = 200;
  const TOTAL = 250;

  function seedMany(fake: Fake, purchasedAt: string): void {
    for (let n = 1; n <= TOTAL; n += 1) fake.tickets.set(`b${n}`, ticket(n, { purchasedAt: ts(purchasedAt) }));
  }
  const keyed = (fake: Fake): number => [...fake.tickets.values()].filter((t) => typeof t['doorKey'] === 'string').length;

  test('M16: at most 200 keys are derived per request, and nothing is lost across calls (full list)', async () => {
    const fake = newFake(FRI_10_SAST);
    seedMany(fake, '2027-01-01T00:00:00Z');
    const first = await getManifest({ fake });
    assert.equal(first.body['full'], true);
    assert.equal(keyed(fake), MAX, 'exactly 200 derivations written');
    assert.equal(entriesOf(first.body).length, MAX, 'a deferred ticket is not sent unkeyed');
    assert.equal(fake.doorKeyWrites.length, MAX);
    // The cursor must re-select everything: not the read time, or the deferred 50 would be skipped for good.
    const cursor = first.body['cursor'] as string;
    assert.notEqual(cursor, FRI_10_SAST, 'the read time is not handed out while tickets are deferred');
    fake.clock.now += 1000;
    const second = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(second.body['full'], true, 'the returned cursor selects a full list again');
    const salt = second.body['salt'] as string;
    assert.deepEqual(
      entriesOf(second.body).map((e) => e['k']).sort(),
      Array.from({ length: TOTAL }, (_, i) => oracleKey(ref(i + 1), salt, 10_000)).sort(),
      'all 250 tickets present exactly once after the second call');
    assert.equal(keyed(fake), TOTAL);
    assert.equal(second.body['cursor'], new Date(fake.clock.now).toISOString(), 'cursor advances to the read time once nothing is deferred');
  });

  test('M16b: a delta that defers keeps the caller cursor, and the next call with it still selects the deferred tickets', async () => {
    const fake = newPrimed(FRI_10_SAST);
    const base = (await getManifest({ fake })).body['cursor'] as string;
    assert.equal(base, FRI_10_SAST);
    fake.clock.now += 60_000;
    seedMany(fake, '2027-09-24T08:00:30Z'); // all settle after the cursor
    const first = await getManifest({ fake }, `?since=${encodeURIComponent(base)}`);
    assert.equal(first.body['full'], false);
    assert.equal(entriesOf(first.body).length, MAX);
    assert.equal(first.body['cursor'], base, 'the caller cursor is returned unchanged while tickets are deferred');
    fake.clock.now += 1000;
    const second = await getManifest({ fake }, `?since=${encodeURIComponent(first.body['cursor'] as string)}`);
    assert.equal(entriesOf(second.body).length, TOTAL, 'the same window re-selects every ticket, keyed ones included');
    assert.equal(keyed(fake), TOTAL);
    assert.equal(new Set(entriesOf(second.body).map((e) => e['k'])).size, TOTAL);
    assert.equal(second.body['cursor'], new Date(fake.clock.now).toISOString());
  });

  test('P1: a key counts only when doorKeyParams equals "<iterations>:<salt>"; anything else is rederived and rewritten', async () => {
    const fake = newFake(FRI_10_SAST);
    const first = await getManifest({ fake });
    const salt = first.body['salt'] as string;
    const params = `10000:${salt}`;
    const decoy = 'ab'.repeat(32);
    fake.tickets.set('p1', ticket(1, { doorKey: decoy, doorKeyParams: params }));
    fake.tickets.set('p2', ticket(2, { doorKey: decoy.replace(/a/g, 'c'), doorKeyParams: `10000:${'0'.repeat(32)}` })); // older salt
    fake.tickets.set('p3', ticket(3, { doorKey: decoy.replace(/a/g, 'd') })); // pre-binding key, no params
    fake.tickets.set('p4', ticket(4, { doorKey: decoy.replace(/a/g, 'e'), doorKeyParams: `5000:${salt}` })); // other iterations
    const { body } = await getManifest({ fake });
    const byKey = new Map(entriesOf(body).map((e) => [e['k'], e]));
    assert.ok(byKey.has(decoy), 'matching parameters: the stored key is trusted, not recomputed');
    for (const n of [2, 3, 4]) {
      assert.ok(byKey.has(oracleKey(ref(n), salt, 10_000)), `ticket ${n} rederived`);
      assert.equal(fake.tickets.get(`p${n}`)?.['doorKey'], oracleKey(ref(n), salt, 10_000));
      assert.equal(fake.tickets.get(`p${n}`)?.['doorKeyParams'], params, `ticket ${n} stamped with current parameters`);
    }
    assert.deepEqual(fake.doorKeyWrites.map((w) => w.id).sort(), ['p2', 'p3', 'p4'], 'the matching ticket is not rewritten');
  });

  test('P1b: every written key carries doorKeyParams, and a second call writes nothing', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { body } = await getManifest({ fake });
    for (const id of ['t1', 't2', 't3', 't7', 't8']) {
      assert.equal(fake.tickets.get(id)?.['doorKeyParams'], `10000:${body['salt'] as string}`, id);
    }
    const writes = fake.doorKeyWrites.length;
    await getManifest({ fake });
    assert.equal(fake.doorKeyWrites.length, writes);
  });

  test('M18: testing is an injected source; absent it is null, present it is passed serverNow and returned', async () => {
    const fake = newFake(FRI_10_SAST);
    const build = (makeLoader({ fake })('lib/door-offline/manifest-build.ts') as {
      buildManifest: (input: Json) => Promise<Json>;
    }).buildManifest;
    const store = {
      getOrCreateConfig: async () => ({ salt: 'a'.repeat(32), iterations: 10_000 }),
      getOrCreateStampKey: async () => 'b'.repeat(64),
      readAll: async () => ({ readTime: new Date(FRI_10_SAST), tickets: [] }),
      readDelta: async () => ({ readTime: new Date(FRI_10_SAST), tickets: [] }),
      saveDoorKeys: async () => undefined,
    };
    const context = { window: WINDOW, daySelectionTypes: [], excludedDaysByType: {} };
    const base = { store, context, showId: SHOW_ID, serverNow: new Date(FRI_10_SAST), since: null, liveMode: true, uid: 'u' };
    assert.equal((await build(base))['testing'], null, 'no source: off');
    const seen: string[] = [];
    const testing = { startedAt: '2027-09-24T07:00:00.000Z', endsAt: '2027-09-24T09:00:00.000Z' };
    const withSource = await build({ ...base, testing: async (now: Date) => { seen.push(now.toISOString()); return testing; } });
    assert.deepEqual(JSON.parse(JSON.stringify(withSource['testing'])), testing);
    assert.deepEqual(seen, [FRI_10_SAST]);
    const off = await build({ ...base, testing: async () => null });
    assert.equal(off['testing'], null);
  });
});

describe('F4 complete and pending (M19), expiry boundary (M13b)', () => {
  const MAX = 200;
  const keysOf = (body: Json): string[] => entriesOf(body).map((e) => e['k'] as string);

  function seedFresh(fake: Fake, count: number, purchasedAt = '2027-01-01T00:00:00Z'): void {
    for (let n = 1; n <= count; n += 1) fake.tickets.set(`c${n}`, ticket(n, { purchasedAt: ts(purchasedAt) }));
  }

  test('M19a: 201 unkeyed tickets: 200 entries, complete false, pending 1, cursor held; the second call completes it with no loss or duplicate', async () => {
    const fake = newFake(FRI_10_SAST);
    seedFresh(fake, MAX + 1);
    const first = await getManifest({ fake });
    assert.equal(entriesOf(first.body).length, MAX);
    assert.equal(first.body['complete'], false, 'a list that omits an eligible ticket must never claim to be complete');
    assert.equal(first.body['pending'], 1);
    const cursor = first.body['cursor'] as string;
    assert.notEqual(cursor, FRI_10_SAST, 'cursor not advanced past the omitted ticket');
    fake.clock.now += 1000;
    const second = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(second.body['complete'], true);
    assert.equal(second.body['pending'], 0);
    const salt = second.body['salt'] as string;
    const keys = keysOf(second.body);
    assert.equal(new Set(keys).size, MAX + 1, 'no duplicate');
    assert.deepEqual([...keys].sort(), Array.from({ length: MAX + 1 }, (_, i) => oracleKey(ref(i + 1), salt, 10_000)).sort(), 'no ticket lost');
    assert.equal(second.body['cursor'], new Date(fake.clock.now).toISOString());
  });

  test('M19b: exactly 200 unkeyed tickets is complete, pending 0, and the cursor advances', async () => {
    const fake = newFake(FRI_10_SAST);
    seedFresh(fake, MAX);
    const { body } = await getManifest({ fake });
    assert.equal(entriesOf(body).length, MAX);
    assert.equal(body['complete'], true);
    assert.equal(body['pending'], 0);
    assert.equal(body['cursor'], FRI_10_SAST);
  });

  test('M19c: a key with mismatched doorKeyParams counts toward the cap and toward pending', async () => {
    const fake = newFake(FRI_10_SAST);
    const salt = (await getManifest({ fake })).body['salt'] as string;
    const decoy = 'ab'.repeat(32);
    for (let n = 1; n <= 150; n += 1) fake.tickets.set(`c${n}`, ticket(n, { purchasedAt: ts('2027-01-01T00:00:00Z') }));
    for (let n = 151; n <= 201; n += 1) {
      fake.tickets.set(`c${n}`, ticket(n, { purchasedAt: ts('2027-01-01T00:00:00Z'), doorKey: decoy, doorKeyParams: `10000:${'0'.repeat(32)}` }));
    }
    const first = await getManifest({ fake });
    assert.ok(salt.length > 0);
    assert.equal(entriesOf(first.body).length, MAX, 'stale-key tickets used derivations from the same cap');
    assert.equal(first.body['complete'], false);
    assert.equal(first.body['pending'], 1);
    assert.ok(!keysOf(first.body).includes(decoy), 'a stale key is never sent');
  });

  test('M19d: a delta that omits nothing is complete true, pending 0; one that omits is complete false', async () => {
    const fake = newPrimed(FRI_10_SAST);
    const base = (await getManifest({ fake })).body['cursor'] as string;
    fake.clock.now += 60_000;
    seedFresh(fake, 3, '2027-09-24T08:00:30Z');
    const small = await getManifest({ fake }, `?since=${encodeURIComponent(base)}`);
    assert.equal(small.body['full'], false);
    assert.equal(entriesOf(small.body).length, 3);
    assert.equal(small.body['complete'], true);
    assert.equal(small.body['pending'], 0);
    const big = newPrimed(FRI_10_SAST);
    const base2 = (await getManifest({ fake: big })).body['cursor'] as string;
    big.clock.now += 60_000;
    seedFresh(big, MAX + 1, '2027-09-24T08:00:30Z');
    const over = await getManifest({ fake: big }, `?since=${encodeURIComponent(base2)}`);
    assert.equal(over.body['full'], false);
    assert.equal(over.body['complete'], false);
    assert.equal(over.body['pending'], 1);
    assert.equal(over.body['cursor'], base2, 'the caller cursor is kept');
  });

  test('M13b: expiry boundary at 01:59, 02:00, 02:01 and 15:00 SAST', async () => {
    const rows: [string, string, string][] = [
      ['01:59 SAST', '2027-09-24T23:59:00.000Z', '2027-09-25T00:00:00.000Z'], // one minute to the cutoff
      ['02:00 SAST', '2027-09-25T00:00:00.000Z', '2027-09-25T12:00:00.000Z'], // cutoff is strictly after: twelve hours
      ['02:01 SAST', '2027-09-25T00:01:00.000Z', '2027-09-25T12:01:00.000Z'],
      ['15:00 SAST', '2027-09-24T13:00:00.000Z', '2027-09-25T00:00:00.000Z'], // 02:00 SAST is 11 h away: it wins over 12 h
    ];
    for (const [label, now, expected] of rows) {
      const { body } = await getManifest({ fake: newFake(now) });
      assert.equal(body['serverNow'], now, label);
      assert.equal(body['grantExpiresAt'], expected, label);
    }
  });
});

describe('F4 list stamp and doorUpdatedAt (M16c, M17)', () => {
  const MAX = 200;
  type StampApi = { verifyDoorListStamp: (key: string, showId: string, stamp: unknown) => Date | null };
  const stampApi = (fake: Fake): StampApi => makeLoader({ fake })('lib/door-offline/list-stamp.ts') as unknown as StampApi;

  test('M16c: every key written stamps doorUpdatedAt, and a phone with an older cursor receives tickets keyed later', async () => {
    const fake = newPrimed(FRI_10_SAST);
    const phoneB = (await getManifest({ fake })).body['cursor'] as string; // complete list of an empty show
    assert.equal(phoneB, FRI_10_SAST);
    // 250 tickets bought long ago (an import): purchasedAt can never select them for a delta.
    for (let n = 1; n <= 250; n += 1) fake.tickets.set(`b${n}`, ticket(n, { purchasedAt: ts('2027-01-01T00:00:00Z') }));
    fake.clock.now += 1000;
    const first = await getManifest({ fake }); // phone A: 200 of 250
    assert.equal(first.body['complete'], false);
    const stamped = [...fake.tickets.values()].filter((t) => t['doorUpdatedAt'] instanceof FakeTimestamp);
    assert.equal(stamped.length, MAX, 'exactly the tickets that were just keyed carry doorUpdatedAt');
    assert.ok(stamped.every((t) => typeof t['doorKey'] === 'string' && (t['doorUpdatedAt'] as FakeTimestamp).ms === fake.clock.now));
    fake.clock.now += 1000;
    const second = await getManifest({ fake }); // phone A again: the 50 left out
    assert.equal(second.body['complete'], true);
    assert.equal([...fake.tickets.values()].filter((t) => t['doorUpdatedAt'] instanceof FakeTimestamp).length, 250);
    fake.clock.now += 1000;
    const delta = await getManifest({ fake }, `?since=${encodeURIComponent(phoneB)}`);
    assert.equal(delta.body['full'], false, 'phone B stays on a delta');
    assert.equal(delta.body['complete'], true);
    const salt = delta.body['salt'] as string;
    assert.deepEqual(
      entriesOf(delta.body).map((e) => e['k']).sort(),
      Array.from({ length: 250 }, (_, i) => oracleKey(ref(i + 1), salt, 10_000)).sort(),
      'all 250, including the 50 that missed the first list, reach the older cursor');
  });

  test('M17: the body carries listStamp, and verifying it with the stored key gives exactly serverNow', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { body } = await getManifest({ fake });
    assert.match(body['listStamp'] as string, /^v1\.\d+\.[0-9a-f]{64}$/);
    assert.match(fake.stampKey ?? '', /^[0-9a-f]{64}$/, 'a 32-byte key, hex');
    const at = stampApi(fake).verifyDoorListStamp(fake.stampKey ?? '', SHOW_ID, body['listStamp']);
    assert.equal(at?.toISOString(), body['serverNow']);
    assert.equal(at?.getTime(), new Date(FRI_10_SAST).getTime());
    fake.clock.now += 5000;
    const next = await getManifest({ fake });
    assert.equal(stampApi(fake).verifyDoorListStamp(fake.stampKey ?? '', SHOW_ID, next.body['listStamp'])?.toISOString(), next.body['serverNow'], 'the stamp follows each response');
    assert.notEqual(next.body['listStamp'], body['listStamp']);
    assert.equal(fake.stampKeyCreates, 1, 'the key is created once and reused');
  });

  test('M17b: a stamp for another show, one flipped character, a wrong key or a wrong type does not verify', async () => {
    const fake = newFake(FRI_10_SAST);
    const stamp = (await getManifest({ fake })).body['listStamp'] as string;
    const key = fake.stampKey ?? '';
    const { verifyDoorListStamp } = stampApi(fake);
    assert.ok(verifyDoorListStamp(key, SHOW_ID, stamp), 'control: the genuine stamp verifies');
    assert.equal(verifyDoorListStamp(key, 'other-show', stamp), null, 'another show');
    assert.equal(verifyDoorListStamp('0'.repeat(64), SHOW_ID, stamp), null, 'another key');
    for (let i = 0; i < stamp.length; i += 1) {
      const original = stamp[i] ?? '';
      if (original === '.') continue;
      const flipped = original === '0' ? '1' : '0';
      assert.equal(verifyDoorListStamp(key, SHOW_ID, stamp.slice(0, i) + flipped + stamp.slice(i + 1)), null, `character ${i} flipped`);
    }
    for (const bad of [null, undefined, 42, {}, '', 'v1', stamp.toUpperCase(), stamp.replace('v1.', 'v2.'), `${stamp}0`, stamp.slice(0, -1)]) {
      assert.equal(verifyDoorListStamp(key, SHOW_ID, bad), null, String(bad));
    }
  });

  test('M17c: two first calls at once leave one key, and both stamps verify with it', async () => {
    const fake = newFake(FRI_10_SAST);
    const [a, b] = await Promise.all([getManifest({ fake }), getManifest({ fake })]);
    assert.equal(a.response.status, 200);
    assert.equal(b.response.status, 200);
    assert.equal(fake.stampKeyCreates, 1, 'exactly one key was created');
    const { verifyDoorListStamp } = stampApi(fake);
    for (const { body } of [a, b]) assert.ok(verifyDoorListStamp(fake.stampKey ?? '', SHOW_ID, body['listStamp']), 'verifies with the surviving key');
  });

  test('M17d: the stamp key appears in no response body, header, audit record or log call', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const seen: string[] = [];
    const take = ({ response, text }: { response: Response; text: string }): void => {
      seen.push(text, JSON.stringify([...response.headers.entries()]));
    };
    const full = await getManifest({ fake });
    take(full);
    take(await getManifest({ fake }, `?since=${encodeURIComponent(full.body['cursor'] as string)}`));
    take(await getManifest({ fake, session: { ok: false, reason: 'no-session' } }));
    take(await getManifest({ fake, roles: ['none'] }));
    take(await getManifest({ fake, windowFails: true }));
    const key = fake.stampKey ?? '';
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.ok(fake.auditRaw.length >= 2, 'the refusals were audited, so the audit check observes something');
    assert.ok(fake.logs.length >= 1, 'the 503 logged, so the log check observes something');
    for (const where of [...seen, ...fake.auditRaw, ...fake.logs, JSON.stringify(fake.audits)]) {
      assert.ok(!where.includes(key), 'the key leaked');
      assert.ok(!where.includes(Buffer.from(key, 'hex').toString('base64')), 'the key leaked as base64');
    }
  });
});

describe('F4 review round 2 (RA paramsChangedAt, RB revert to reserved, RC rate limits)', () => {
  const setup = async (): Promise<{ fake: Fake; first: Json; salt: string }> => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const first = (await getManifest({ fake })).body;
    return { fake, first, salt: first['salt'] as string };
  };
  const OTHER_SALT = '9'.repeat(32);

  test('RA1: a cursor older than doorConfig.paramsChangedAt gets full:true with every keyed ticket, under the new salt', async () => {
    const { fake, first } = await setup();
    const cursor = first['cursor'] as string;
    fake.clock.now += 60_000;
    // The key parameters change: salt differs and paramsChangedAt is set with it.
    assert.ok(fake.config);
    fake.config['salt'] = OTHER_SALT;
    fake.config['paramsChangedAt'] = new FakeTimestamp(fake.clock.now);
    fake.clock.now += 1000;
    const { body } = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(body['full'], true, 'a delta cannot replace keys held under the old salt');
    assert.equal(body['salt'], OTHER_SALT);
    assert.deepEqual(
      entriesOf(body).map((e) => e['k']).sort(),
      STORED_REFS.map((r) => oracleKey(r, OTHER_SALT, 10_000)).sort(),
      'every keyed ticket, rederived under the new salt, not an empty delta');
  });

  test('RA2: a cursor newer than paramsChangedAt stays a delta', async () => {
    const { fake, first } = await setup();
    fake.clock.now += 60_000;
    assert.ok(fake.config);
    fake.config['paramsChangedAt'] = new FakeTimestamp(fake.clock.now - 30_000); // changed before the cursor was issued
    const cursor = new Date(fake.clock.now - 10_000).toISOString();
    fake.clock.now += 1000;
    const { body } = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(body['full'], false);
    assert.equal(entriesOf(body).length, 0, 'nothing changed since: an empty delta');
    assert.ok(first['cursor']);
  });

  test('RB1: a keyed ticket that goes paid -> reserved arrives in the delta as s:void', async () => {
    const { fake, first, salt } = await setup();
    assert.ok(entriesOf(first).some((e) => e['k'] === oracleKey(ref(1), salt, 10_000) && e['s'] === 'paid'));
    const cursor = first['cursor'] as string;
    fake.clock.now += 60_000;
    Object.assign(fake.tickets.get('t1') ?? {}, { status: 'reserved', doorUpdatedAt: new FakeTimestamp(fake.clock.now) });
    const writesBefore = fake.doorKeyWrites.length;
    const { body } = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(body['full'], false);
    const entries = entriesOf(body);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.['k'], oracleKey(ref(1), salt, 10_000));
    assert.equal(entries[0]?.['s'], 'void', 'the phone overwrites its paid entry');
    assert.deepEqual(Object.keys(entries[0] ?? {}).sort(), ['c', 'd', 'k', 's', 't', 'x']);
    assert.equal(fake.doorKeyWrites.length, writesBefore, 'no new key derived for it');
  });

  test('RB2: a reserved ticket that never had a key stays out of the list and the delta', async () => {
    const { fake, first } = await setup();
    const cursor = first['cursor'] as string;
    fake.clock.now += 60_000;
    fake.tickets.set('t9', ticket(9, { status: 'reserved', purchasedAt: new FakeTimestamp(fake.clock.now), doorUpdatedAt: new FakeTimestamp(fake.clock.now) }));
    const writesBefore = fake.doorKeyWrites.length;
    const delta = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(entriesOf(delta.body).length, 0);
    assert.equal(fake.doorKeyWrites.length, writesBefore, 'no key was derived for it');
    assert.equal(fake.tickets.get('t9')?.['doorKey'], undefined);
    const full = await getManifest({ fake });
    assert.ok(!entriesOf(full.body).some((e) => e['k'] === oracleKey(ref(9), full.body['salt'] as string, 10_000)));
    assert.equal(full.body['pending'], 0);
  });

  const HOUR = 3_600_000;
  const rateSetup = (): { fake: Fake; uidRef: { uid: string }; get: (query?: string) => ReturnType<ReturnType<typeof makeRoute>> } => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const uidRef = { uid: 'uid-a' };
    return { fake, uidRef, get: makeRoute({ fake, uidRef }) };
  };
  const statuses = async (get: ReturnType<typeof makeRoute>, count: number, query = ''): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < count; i += 1) out.push((await get(query)).response.status);
    return out;
  };

  test('RC1: the 7th full list in an hour is 429 with Retry-After, no ticket is read, and a delta still works', async () => {
    const { fake, get } = rateSetup();
    assert.deepEqual(await statuses(get, 6), [200, 200, 200, 200, 200, 200]);
    const reads = fake.ticketReads;
    const accesses = fake.accesses;
    const refused = await get();
    assert.equal(refused.response.status, 429);
    assert.deepEqual(refused.body, { success: false, code: 'rate-limited', error: 'Too many attempts. Please try again later.' });
    const retry = Number(refused.response.headers.get('retry-after'));
    assert.ok(Number.isInteger(retry) && retry > 0 && retry <= 3600, `Retry-After ${retry}`);
    assert.match(refused.response.headers.get('cache-control') ?? '', /private/);
    assert.match(refused.response.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(fake.ticketReads, reads, 'a refused request reads no ticket');
    assert.ok(fake.accesses >= accesses, 'a full-only refusal may read the window and config to plan, never a ticket');
    // Full and delta are separate buckets: a delta is still served, and the next full is still refused.
    const delta = await get(`?since=${encodeURIComponent(FRI_10_SAST)}`);
    assert.equal(delta.response.status, 200);
    assert.equal(delta.body['full'], false);
    assert.equal((await get()).response.status, 429);
    // Once the delta bucket is empty too, the early guard refuses before any Firestore access.
    const since = `?since=${encodeURIComponent(FRI_10_SAST)}`;
    for (let i = 0; i < 59; i += 1) await get(since);
    const before = fake.accesses;
    assert.equal((await get(since)).response.status, 429);
    assert.equal((await get()).response.status, 429);
    assert.equal(fake.accesses, before, 'both buckets empty: refused with no Firestore access at all');
  });

  test('RC2: the 13th full list in a day is 429 even though each hour stayed under its cap', async () => {
    const { fake, get } = rateSetup();
    assert.deepEqual(await statuses(get, 6), [200, 200, 200, 200, 200, 200]);
    fake.clock.now += 61 * 60_000;
    assert.deepEqual(await statuses(get, 6), [200, 200, 200, 200, 200, 200]);
    fake.clock.now += 61 * 60_000;
    const refused = await get();
    assert.equal(refused.response.status, 429, 'daily cap');
    assert.ok(Number(refused.response.headers.get('retry-after')) > HOUR / 1000, 'the wait is the daily one, longer than an hour');
    assert.ok(Number(refused.response.headers.get('retry-after')) <= 24 * HOUR / 1000);
  });

  test('RC3: the 61st delta in an hour is 429, the 60th is not', async () => {
    const { get } = rateSetup();
    const since = `?since=${encodeURIComponent(FRI_10_SAST)}`;
    const results = await statuses(get, 60, since);
    assert.ok(results.every((s) => s === 200), 'sixty deltas are served');
    const refused = await get(since);
    assert.equal(refused.response.status, 429);
    assert.ok(Number(refused.response.headers.get('retry-after')) > 0);
  });

  test('RC4: requests refused by the hourly cap do not spend the daily allowance', async () => {
    const { fake, get } = rateSetup();
    assert.deepEqual(await statuses(get, 6), [200, 200, 200, 200, 200, 200]);
    assert.ok((await statuses(get, 10)).every((s) => s === 429), 'ten hourly refusals');
    fake.clock.now += 61 * 60_000;
    assert.deepEqual(await statuses(get, 6), [200, 200, 200, 200, 200, 200], 'the daily count is 12, not 22');
  });

  test('RC5: one account\'s use does not limit another, and limits are not lifted by it either', async () => {
    const { uidRef, get } = rateSetup();
    assert.deepEqual(await statuses(get, 6), [200, 200, 200, 200, 200, 200]);
    assert.equal((await get()).response.status, 429);
    uidRef.uid = 'uid-b';
    assert.deepEqual(await statuses(get, 6), [200, 200, 200, 200, 200, 200], 'uid-b has its own allowance');
    assert.equal((await get()).response.status, 429);
    uidRef.uid = 'uid-a';
    assert.equal((await get()).response.status, 429, 'uid-a is still limited');
  });

  test('RC6: a refusal for authentication comes before and never spends the limiter', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const uidRef = { uid: 'uid-a' };
    const denied = makeRoute({ fake, uidRef, session: { ok: false, reason: 'no-session' } });
    assert.ok((await statuses(denied, 20)).every((s) => s === 401), 'a signed-out caller always gets 401, never 429');
  });

  // D1 (fixed in 649abb8d): the limiter used to classify by the raw `since`, while a cursor older
  // than paramsChangedAt is answered with a FULL list, so such a request was billed as a delta.
  test('D1: a request answered with full:true is counted against the full-list budget', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const get = makeRoute({ fake });
    const first = (await get()).body;
    fake.clock.now += 60_000;
    assert.ok(fake.config);
    fake.config['paramsChangedAt'] = new FakeTimestamp(fake.clock.now);
    fake.clock.now += 1000;
    const since = `?since=${encodeURIComponent(first['cursor'] as string)}`;
    const results: number[] = [];
    for (let i = 0; i < 12; i += 1) results.push((await get(since)).response.status);
    assert.ok(results.includes(429), 'twelve full-list reads in one hour must hit the full-list cap of six');
  });
});

describe('F4 review round 3 (config fallbacks, limiter bookkeeping, stamp canonical form)', () => {
  const PARAMS = { salt: '1'.repeat(32), iterations: 10_000 };
  const q = (since: string): string => `?since=${encodeURIComponent(since)}`;

  test('RD1: a doorConfig with only createdAt uses it as the change time: older cursor full, newer cursor delta', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    fake.config = { ...PARAMS, createdAt: ts('2027-09-24T07:00:00Z') };
    assert.equal((await getManifest({ fake }, q('2027-09-24T06:00:00.000Z'))).body['full'], true, 'cursor before createdAt');
    assert.equal((await getManifest({ fake }, q('2027-09-24T07:30:00.000Z'))).body['full'], false, 'cursor after createdAt');
  });

  test('RD2: a doorConfig with neither field has an unknown change time: every cursor gets a full list', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    fake.config = { ...PARAMS };
    for (const since of ['2027-09-24T06:00:00.000Z', '2027-09-24T07:30:00.000Z', '2027-09-24T07:59:59.000Z']) {
      assert.equal((await getManifest({ fake }, q(since))).body['full'], true, since);
    }
  });

  test('RD3: paramsChangedAt wins over createdAt when both exist', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    fake.config = { ...PARAMS, createdAt: ts('2027-09-01T00:00:00Z'), paramsChangedAt: ts('2027-09-24T07:00:00Z') };
    assert.equal((await getManifest({ fake }, q('2027-09-24T06:00:00.000Z'))).body['full'], true);
    assert.equal((await getManifest({ fake }, q('2027-09-24T07:30:00.000Z'))).body['full'], false);
  });

  test('RE1: a daily-refused full request counts nowhere: Retry-After does not grow, and the hourly allowance is intact when the day frees', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const get = makeRoute({ fake });
    const MIN = 60_000;
    for (let i = 0; i < 6; i += 1) assert.equal((await get()).response.status, 200);
    fake.clock.now += 61 * MIN;
    for (let i = 0; i < 6; i += 1) assert.equal((await get()).response.status, 200);
    fake.clock.now += (1435 - 61) * MIN; // 23 h 55 min after the first batch: the day is still full
    const waits: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const refused = await get();
      assert.equal(refused.response.status, 429, `daily refusal ${i}`);
      waits.push(refused.response.headers.get('retry-after') ?? '');
    }
    assert.equal(new Set(waits).size, 1, `a refused request does not extend the wait: ${waits.join(',')}`);
    fake.clock.now += 6 * MIN; // the first batch has left the day; the refusals are inside the hour
    const results: number[] = [];
    for (let i = 0; i < 6; i += 1) results.push((await get()).response.status);
    assert.deepEqual(results, [200, 200, 200, 200, 200, 200], 'the refusals did not spend the hourly allowance');
  });

  test('RE2: an hourly-refused request does not extend its own Retry-After either', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const get = makeRoute({ fake });
    for (let i = 0; i < 6; i += 1) await get();
    const waits: string[] = [];
    for (let i = 0; i < 8; i += 1) waits.push((await get()).response.headers.get('retry-after') ?? '');
    assert.equal(new Set(waits).size, 1, waits.join(','));
    fake.clock.now += 3_600_001;
    assert.equal((await get()).response.status, 200, 'the hour passes: refusals did not keep the window full');
  });

  test('RF1: a stamp with leading zeros in the milliseconds is rejected, though its MAC is genuine', async () => {
    const fake = newFake(FRI_10_SAST);
    const stamp = (await getManifest({ fake })).body['listStamp'] as string;
    const { verifyDoorListStamp } = makeLoader({ fake })('lib/door-offline/list-stamp.ts') as unknown as {
      verifyDoorListStamp: (key: string, showId: string, stamp: unknown) => Date | null;
    };
    const key = fake.stampKey ?? '';
    assert.ok(verifyDoorListStamp(key, SHOW_ID, stamp), 'control: the canonical stamp verifies');
    assert.equal(verifyDoorListStamp(key, SHOW_ID, stamp.replace('v1.', 'v1.0')), null, 'v1.0<ms>.<mac>');
    assert.equal(verifyDoorListStamp(key, SHOW_ID, stamp.replace('v1.', 'v1.0001')), null, 'v1.0001<ms>.<mac>');
  });
});

describe('F4 entry order (RG)', () => {
  const COUNT = 24;
  const sorted = (keys: string[]): string[] => [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  /** Tickets are stored newest purchase first, so storage order equals reverse purchase order. */
  function seedReversed(fake: Fake, firstPurchase: number): void {
    for (let n = COUNT; n >= 1; n -= 1) {
      fake.tickets.set(`r${n}`, ticket(n, { purchasedAt: new FakeTimestamp(firstPurchase + n * 1000) }));
    }
  }

  test('RG1: a full list and a delta both list entries sorted by k, whatever order the tickets were bought or stored in', async () => {
    const fake = newPrimed(FRI_10_SAST);
    const base = (await getManifest({ fake })).body['cursor'] as string;
    fake.clock.now += 60_000;
    seedReversed(fake, fake.clock.now - 30_000); // all bought after the cursor
    for (const [label, query] of [['full', ''], ['delta', `?since=${encodeURIComponent(base)}`]] as const) {
      const { body } = await getManifest({ fake }, query);
      assert.equal(body['full'], label === 'full', label);
      const keys = entriesOf(body).map((e) => e['k'] as string);
      assert.equal(keys.length, COUNT, label);
      assert.deepEqual(keys, sorted(keys), `${label}: entries sorted by k`);
      const salt = body['salt'] as string;
      // Control: the purchase order itself is not sorted, so the assertion above observes the sort.
      const purchaseOrder = Array.from({ length: COUNT }, (_, i) => oracleKey(ref(i + 1), salt, 10_000));
      assert.notDeepEqual(purchaseOrder, sorted(purchaseOrder), 'fixture is not accidentally sorted');
      assert.deepEqual(keys, sorted(purchaseOrder), `${label}: exactly the expected keys`);
    }
  });
});

describe('F4 round 4 (same-millisecond change, served-kind billing, shipped error strings)', () => {
  const q = (since: string): string => `?since=${encodeURIComponent(since)}`;
  const CHANGED = '2027-09-24T07:30:00.000Z';

  test('RH1: a cursor equal to paramsChangedAt gets a full list; one millisecond later stays a delta', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    assert.ok(fake.config);
    fake.config['paramsChangedAt'] = ts(CHANGED);
    assert.equal((await getManifest({ fake }, q(CHANGED))).body['full'], true, 'same instant');
    assert.equal((await getManifest({ fake }, q('2027-09-24T07:29:59.999Z'))).body['full'], true, 'one ms before');
    assert.equal((await getManifest({ fake }, q('2027-09-24T07:30:00.001Z'))).body['full'], false, 'one ms after');
  });

  test('RH2: 60 deltas, then a delta request forced full by a parameter change is served 200 and billed to the full bucket only', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const get = makeRoute({ fake });
    const since = q(FRI_10_SAST);
    for (let i = 0; i < 60; i += 1) assert.equal((await get(since)).response.status, 200, `delta ${i + 1}`);
    assert.equal((await get(since)).response.status, 429, 'control: the delta bucket is now empty');
    assert.ok(fake.config);
    fake.config['paramsChangedAt'] = ts(FRI_10_SAST); // the parameters changed at the cursor's instant
    const forced = await get(since);
    assert.equal(forced.response.status, 200, 'served although the delta bucket is empty: it is a full list');
    assert.equal(forced.body['full'], true);
    for (let i = 0; i < 5; i += 1) assert.equal((await get()).response.status, 200, `full ${i + 2} of 6`);
    assert.equal((await get()).response.status, 429, 'exactly one full allowance was spent by the forced list');
  });

  test('RH3: the 429, 503 and 500 bodies carry the strings the existing door route ships', async () => {
    const limited = makeRoute({ fake: newPrimed(FRI_10_SAST) });
    for (let i = 0; i < 6; i += 1) await limited();
    assert.deepEqual((await limited()).body, { success: false, code: 'rate-limited', error: 'Too many attempts. Please try again later.' });
    const unavailable = await getManifest({ fake: newPrimed(FRI_10_SAST), windowFails: true });
    assert.equal(unavailable.response.status, 503);
    assert.deepEqual(unavailable.body, { success: false, code: 'unavailable', error: 'Check-in failed. Please try again.' });
    const broken = newPrimed(FRI_10_SAST);
    broken.config = { salt: 'not-hex', iterations: 10_000 };
    const failed = await getManifest({ fake: broken });
    assert.equal(failed.response.status, 500);
    assert.deepEqual(failed.body, { success: false, code: 'infra-error', error: 'Check-in failed. Please try again.' });
  });
});

describe('F4 round 4 cursor precision', () => {
  test('RH4: a ticket updated in the same millisecond as the cursor but after the read reaches the next delta', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    fake.clock.now += 0.2; // the read happens 0.2 ms into the millisecond; the cursor is that read time truncated DOWN
    const full = await getManifest({ fake });
    const cursor = full.body['cursor'] as string;
    assert.equal(cursor, FRI_10_SAST, 'cursor truncated down to the millisecond');
    // Firestore stamps microseconds: this write lands 0.3 ms later, in the cursor's own millisecond.
    Object.assign(fake.tickets.get('t1') as Json, {
      status: 'checked-in', checkedInAt: new FakeTimestamp(fake.clock.now + 0.3),
      checkIns: { [FRI]: new FakeTimestamp(fake.clock.now + 0.3) }, doorUpdatedAt: new FakeTimestamp(fake.clock.now + 0.3),
    });
    fake.clock.now += 60_000;
    const delta = await getManifest({ fake }, `?since=${encodeURIComponent(cursor)}`);
    assert.equal(delta.body['full'], false);
    const entries = entriesOf(delta.body);
    // Tickets keyed by the first call were stamped in that same millisecond, before the read: the
    // delta may repeat them (harmless over-inclusion). What it must never do is drop the later write.
    const key = oracleKey(ref(1), delta.body['salt'] as string, 10_000);
    const t1 = entries.find((e) => e['k'] === key);
    assert.ok(t1, 'the ticket updated after the read, in the same millisecond, is in the delta');
    assert.equal(t1['s'], 'checked-in');
  });
});

describe('F4 round 5 (config read time, params in every body, all-requests bucket)', () => {
  const q = (since: string): string => `?since=${encodeURIComponent(since)}`;

  test('RI1: a salt change between the config read and the ticket read leaves the cursor at or before paramsChangedAt, so the next request is full', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const first = await getManifest({ fake }, q('2027-09-24T07:30:00.000Z'));
    const cursor0 = first.body['cursor'] as string;
    fake.clock.now += 60_000;
    const readAt = fake.clock.now;
    fake.beforeTicketRead = () => { // the parameters change after the config was read, before the tickets are
      fake.clock.now += 5;
      assert.ok(fake.config);
      fake.config['salt'] = 'a'.repeat(32);
      fake.config['paramsChangedAt'] = new FakeTimestamp(fake.clock.now);
    };
    const racing = await getManifest({ fake }, q(cursor0));
    assert.equal(racing.body['full'], false, 'served under the old salt it read');
    const cursor = new Date(racing.body['cursor'] as string).getTime();
    assert.equal(cursor, readAt, 'the cursor is the config read time, not the later ticket read time');
    assert.ok(cursor <= (fake.config?.['paramsChangedAt'] as FakeTimestamp).ms, 'at or before the change');
    const next = await getManifest({ fake }, q(racing.body['cursor'] as string));
    assert.equal(next.body['full'], true, 'the next request replaces the list under the new salt');
    assert.equal(next.body['salt'], 'a'.repeat(32));
  });

  test('RI1b: with no config read time at all, a salt change during the read still leads to a full list next time', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    fake.noConfigReadTime = true;
    const first = await getManifest({ fake }, q('2027-09-24T07:30:00.000Z'));
    fake.clock.now += 60_000;
    fake.beforeTicketRead = () => {
      fake.clock.now += 5;
      assert.ok(fake.config);
      fake.config['salt'] = 'a'.repeat(32);
      fake.config['paramsChangedAt'] = new FakeTimestamp(fake.clock.now);
      fake.clock.now += 5; // the tickets are read a little after the change
    };
    const racing = await getManifest({ fake }, q(first.body['cursor'] as string));
    const next = await getManifest({ fake }, q(racing.body['cursor'] as string));
    assert.equal(next.body['full'], true, 'cursor must not be later than the change when the config read time is unknown');
  });

  test('RI2: every full and delta body carries salt and iterations', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const full = await getManifest({ fake });
    fake.clock.now += 60_000;
    const delta = await getManifest({ fake }, q(full.body['cursor'] as string));
    assert.equal(delta.body['full'], false);
    for (const body of [full.body, delta.body]) {
      assert.match(String(body['salt']), /^[0-9a-f]{32}$/);
      assert.equal(body['iterations'], 10_000);
    }
  });

  test('RI3: the 121st list request in an hour is 429 before any Firestore access, and a refusal by that bucket is not counted again', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    const get = makeRoute({ fake });
    const since = q(FRI_10_SAST);
    for (let i = 0; i < 60; i += 1) assert.equal((await get(since)).response.status, 200, `delta ${i + 1}`);
    // The delta bucket is empty but the full bucket is not, so the early guard cannot refuse: each of
    // these reads the config before the delta bucket refuses it. Only the all-requests bucket bounds them.
    for (let i = 60; i < 120; i += 1) {
      const before = fake.accesses;
      assert.equal((await get(since)).response.status, 429, `request ${i + 1}`);
      assert.ok(fake.accesses > before, `request ${i + 1} was refused only after reading`);
    }
    const before = fake.accesses;
    const refused = await get(since);
    assert.equal(refused.response.status, 429, 'the 121st request');
    assert.equal(fake.accesses, before, 'refused before any Firestore access');
    const retry = Number(refused.response.headers.get('retry-after'));
    fake.clock.now += 1_000;
    const again = await get(since);
    assert.equal(again.response.status, 429);
    assert.ok(Number(again.response.headers.get('retry-after')) <= retry, 'refusals by that bucket do not extend Retry-After');
  });
});

describe('Split F3 door list on an unknown environment (route level)', () => {
  test('unknown: 503, no Firestore access, nothing created or written, no audit row, no rate bucket spent', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const route = makeRoute({ fake, hostEnv: 'unknown' });
    // Far more requests than the all-requests bucket allows (120 an hour): a counted one would turn into a 429.
    for (let i = 0; i < 130; i++) {
      const { response, body } = await route();
      assert.equal(response.status, 503);
      assert.equal(body['success'], false);
      assert.equal(body['code'], 'unavailable');
      assert.equal(body['error'], 'Check-in failed. Please try again.');
    }
    assert.equal(fake.accesses, 0, 'no Firestore access of any kind');
    assert.equal(fake.ticketReads, 0);
    assert.deepEqual(fake.doorKeyWrites, []);
    assert.deepEqual(fake.configCreates, []);
    assert.equal(fake.config, null);
    assert.equal(fake.stampKeyCreates, 0);
    assert.deepEqual(fake.audits, []);
    assert.deepEqual(fake.auditRaw, []);
  });

  test('the live list is unchanged and is not 503', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { response } = await getManifest({ fake, hostEnv: 'live' });
    assert.equal(response.status, 200);
  });
});

describe('Split F5 door list per host environment (route level)', () => {
  const keysOf = (body: Json): string[] => entriesOf(body).map((e) => e['k'] as string).sort();
  const expectedKeys = (body: Json, refs: string[]): string[] => refs.map((r) => oracleKey(r, body['salt'] as string, 10_000)).sort();

  test('beta: the list holds only test-stamped and unstamped tickets, never a live one', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { response, body } = await getManifest({ fake, hostEnv: 'beta' });
    assert.equal(response.status, 200);
    assert.deepEqual(keysOf(body), expectedKeys(body, [ref(7), ref(8)]));
    for (const live of [1, 2, 3]) assert.ok(!keysOf(body).includes(expectedKeys(body, [ref(live)])[0] as string), `live ticket ${live} absent`);
  });

  test('local: the list is the same as beta', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { body } = await getManifest({ fake, hostEnv: 'local' });
    assert.deepEqual(keysOf(body), expectedKeys(body, [ref(7), ref(8)]));
  });
});

describe('Row M15: door-test tickets in the list (route level)', () => {
  const TESTING = { on: true, startedAt: new Date('2027-09-20T08:00:00Z'), endsAt: new Date('2027-09-21T08:00:00Z') };
  const TEST_NOW = '2027-09-20T10:00:00.000Z';
  const TEST_REF = 'TEST-2027-AAAAAAAAAAAA';
  const seedTest = (fake: Fake): void => {
    fake.testTickets.set('tt1', { bookingRef: TEST_REF, env: 'beta', ticketType: 'vip', status: 'paid', chosenDay: null, checkIns: null, doorKey: null });
    fake.testTickets.set('tt2', { bookingRef: 'TEST-2027-BBBBBBBBBBBB', env: 'live', ticketType: 'vip', status: 'paid', chosenDay: null, checkIns: null, doorKey: null });
  };
  const testEntries = (body: Json): Json[] => entriesOf(body).filter((e) => e['z'] === true);

  test('testing on, beta: the header and this environment\'s test entries only, keyed and marked z', async () => {
    const fake = newPrimed(TEST_NOW);
    seed(fake);
    seedTest(fake);
    const { response, body } = await getManifest({ fake, hostEnv: 'beta', testingState: TESTING });
    assert.equal(response.status, 200);
    assert.deepEqual(body['testing'], { on: true, startedAt: TESTING.startedAt.toISOString(), endsAt: TESTING.endsAt.toISOString() });
    const tests = testEntries(body);
    assert.equal(tests.length, 1, 'only the beta ticket, never the live one');
    assert.equal(tests[0]?.['k'], oracleKey(TEST_REF, body['salt'] as string, body['iterations'] as number));
    assert.equal(tests[0]?.['x'], false);
    assert.equal(fake.testTickets.get('tt1')?.['doorKey'], tests[0]?.['k'], 'the key is stored for the batch route');
    assert.ok(!JSON.stringify(body).includes('TEST-2027'), 'no reference on the wire');
  });

  test('more test tickets than one page: every one is listed and the list is complete', async () => {
    const fake = newPrimed(TEST_NOW);
    seed(fake);
    for (let i = 0; i < 201; i += 1) {
      const ref = `TEST-2027-${String(i).padStart(12, 'A')}`;
      fake.testTickets.set(`tt${String(i).padStart(4, '0')}`, { bookingRef: ref, env: 'beta', ticketType: 'vip', status: 'paid', chosenDay: null, checkIns: null, doorKey: null });
    }
    const { body } = await getManifest({ fake, hostEnv: 'beta', testingState: TESTING });
    assert.equal(testEntries(body).length, 201, 'the 201st ticket is on the phone');
    assert.equal(body['complete'], true);
  });

  test('testing off: no header and no z entries, and the test collection is not read', async () => {
    const fake = newPrimed(TEST_NOW);
    seed(fake);
    seedTest(fake);
    const { body } = await getManifest({ fake, hostEnv: 'beta', testingState: null });
    assert.equal(body['testing'], null);
    assert.equal(testEntries(body).length, 0);
    assert.equal(fake.testTicketReads, 0);
  });

  test('live inside the real show window: testing on still serves neither', async () => {
    const fake = newPrimed(FRI_10_SAST);
    seed(fake);
    seedTest(fake);
    const state = { on: true, startedAt: new Date('2027-09-24T06:00:00Z'), endsAt: new Date('2027-09-24T12:00:00Z') };
    const { body } = await getManifest({ fake, hostEnv: 'live', testingState: state });
    assert.equal(body['testing'], null);
    assert.equal(testEntries(body).length, 0);
    assert.equal(fake.testTicketReads, 0);
  });

  test('live outside the show window with live testing on: the live environment\'s test tickets', async () => {
    const fake = newPrimed(TEST_NOW);
    seed(fake);
    seedTest(fake);
    const { body } = await getManifest({ fake, hostEnv: 'live', testingState: TESTING });
    assert.deepEqual(body['testing'], { on: true, startedAt: TESTING.startedAt.toISOString(), endsAt: TESTING.endsAt.toISOString() });
    assert.equal(testEntries(body).length, 1);
    assert.equal(testEntries(body)[0]?.['k'], oracleKey('TEST-2027-BBBBBBBBBBBB', body['salt'] as string, body['iterations'] as number));
  });
});
