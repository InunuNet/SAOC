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
  'lib/booking-ref-normalize.ts', 'lib/show-days.ts',
  'lib/admin-capability-gate.ts', 'lib/admin-request-guard.ts', 'lib/site-hosts.ts',
  'lib/checkin-context.ts', 'lib/checkin-day-policy.ts', 'lib/checkin-test-ticket-guard.ts',
  'lib/tickets-constants.ts', 'sanity/queries.ts',
  // Only to prove the manifest route refuses exactly as the existing door route does.
  'app/api/admin/checkin/route.ts', 'lib/checkin.ts', 'lib/booking-ref.ts', 'lib/checkin-audit.ts',
  'lib/admin-json-body.ts', 'components/admin/DoorResultBanner.tsx',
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
  tickets: Map<string, Json>;
  config: Json | null;
  /** Every Firestore access (a collection() call) the request made. */
  accesses: number;
  doorKeyWrites: { id: string; doorKey: unknown }[];
  configCreates: Json[];
  clock: { now: number };
  audits: Json[];
}

function newFake(now: string): Fake {
  return { tickets: new Map(), config: null, accesses: 0, doorKeyWrites: [], configCreates: [], clock: { now: new Date(now).getTime() }, audits: [] };
}

function fakeDb(fake: Fake): Json {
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
    get: async () => ({
      docs: [...fake.tickets.entries()].filter(([, data]) => filters.every((f) => f(data))).map(([id, data]) => ({ id, data: () => data })),
      readTime: new FakeTimestamp(fake.clock.now),
    }),
  });
  return {
    collection: (name: string) => {
      fake.accesses += 1;
      if (name === 'tickets') return { ...query([]), doc: (id: string) => ({ ticketId: id }) };
      assert.equal(name, 'doorConfig', `unexpected collection ${name}`);
      return {
        doc: () => ({
          get: async () => ({ exists: fake.config !== null, data: () => fake.config ?? undefined }),
          create: async (data: Json) => {
            if (fake.config !== null) throw Object.assign(new Error('exists'), { code: 6 });
            fake.config = { ...data };
            fake.configCreates.push(data);
          },
        }),
      };
    },
    batch: () => {
      const ops: { id: string; patch: Json }[] = [];
      return {
        update: (ref: { ticketId: string }, patch: Json) => { ops.push({ id: ref.ticketId, patch }); },
        commit: async () => {
          for (const { id, patch } of ops) {
            const data = fake.tickets.get(id);
            assert.ok(data, `update of unknown ticket ${id}`);
            Object.assign(data, patch);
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
  testMode?: boolean;
  traits?: unknown[];
  windowFails?: boolean;
}

function makeLoader({ fake, session, roles = ['scan-checkin'], testMode = false, traits = [], windowFails = false }: Options): (relative: string) => Json {
  const cache = new Map<string, { exports: Json }>();
  const nodeRequire = require;
  const db = fakeDb(fake);
  const PinnedDate = pinnedDate(fake.clock);
  const decodedToken = { uid: 'staff-uid', roles };
  const stubs: Record<string, unknown> = {
    'firebase-admin/firestore': {
      getFirestore: () => db, Timestamp: FakeTimestamp, FieldValue: { serverTimestamp: () => SERVER_TIMESTAMP },
    },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    '@/lib/ticketing-test-mode': { isTicketingTestMode: () => testMode },
    '@/lib/admin-auth': {
      getAdminSession: async () => session ?? { ok: true, decodedToken },
      isAdminToken: () => true,
      hasCapability: (token: { roles?: string[] }, _show: string, capability: string) => (token.roles ?? []).includes(capability),
    },
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({ addCheckinAttempt: async () => ({ id: 'audit' }) }) },
    '@/lib/checkin-unauth-audit': { auditNotAuthorizedAttempt: async (input: Json) => { fake.audits.push({ error: input['error'] }); return true; } },
    '@/lib/show-window-lookup': {
      resolveShowWindowLookup: async () => () => WINDOW,
      resolveShowWindowLookupStrict: async () => {
        if (windowFails) throw new Error('show window unavailable on a cold cache');
        return () => WINDOW;
      },
    },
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
      module: loaded, exports: loaded.exports, require: resolve, console: { ...console, error: () => undefined, warn: () => undefined },
      Date: PinnedDate, process: { env: { NODE_ENV: 'test' } }, URL, TextEncoder, Uint8Array, crypto: globalThis.crypto,
    }, { filename: relative, timeout: 20_000 });
    return loaded.exports;
  }
  return loadModule;
}

type Handler = (request: Request) => Promise<Response>;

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
    const { response, body } = await getManifest({ fake, testMode: false });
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
      'liveMode', 'pending', 'salt', 'schema', 'serverNow', 'showId', 'testing', 'uid', 'window',
    ]);
  });

  test('M5b: a test-mode or untagged ticket is never admittable from a real-show list', async () => {
    const fake = newFake(FRI_10_SAST);
    seed(fake);
    const { body } = await getManifest({ fake, testMode: false });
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
    const fake = newFake(FRI_10_SAST);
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
    const fake = newFake(FRI_10_SAST);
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

describe('F4 bounded derivation, key parameters, injected testing (M16-M18)', () => {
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
    const fake = newFake(FRI_10_SAST);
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

  test('M17: a key counts only when doorKeyParams equals "<iterations>:<salt>"; anything else is rederived and rewritten', async () => {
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

  test('M17b: every written key carries doorKeyParams, and a second call writes nothing', async () => {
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
    const fake = newFake(FRI_10_SAST);
    const base = (await getManifest({ fake })).body['cursor'] as string;
    fake.clock.now += 60_000;
    seedFresh(fake, 3, '2027-09-24T08:00:30Z');
    const small = await getManifest({ fake }, `?since=${encodeURIComponent(base)}`);
    assert.equal(small.body['full'], false);
    assert.equal(entriesOf(small.body).length, 3);
    assert.equal(small.body['complete'], true);
    assert.equal(small.body['pending'], 0);
    const big = newFake(FRI_10_SAST);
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
