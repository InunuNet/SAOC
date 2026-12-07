/**
 * Door plan route acceptance rows (contract A8), F6 block: POST /api/admin/tickets/void, rows V1-V3
 * (V4, the void in the manifest delta, runs on the manifest branch where the manifest exists:
 * lib/door-offline/door-routes.test.ts "V4"). Written by the test author, not the dev. Source:
 * .agent/memory/project/specs/offline-door-checkin/goldens/route-behaviour.md.
 *
 * File name differs from door-routes.test.ts (F4/F5 branch) so the two branches never conflict.
 *
 * Pattern: real source transpiled in memory and run in a vm with only named modules loadable, an
 * in-memory fake Firestore with transactions, a role-based fake session over the REAL role table
 * (lib/admin-roles.ts) and a pinned clock. No server, network, build or browser.
 * Run: pnpm exec tsx --test lib/door-offline/door-void-routes.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import tsc from 'typescript';

const root = path.resolve(__dirname, '../..');

type Json = Record<string, unknown>;

const ALLOWED = new Set([
  'app/api/admin/tickets/void/route.ts', 'lib/ticket-void.ts', 'lib/admin-page-guard.ts', 'lib/admin-login-redirect.ts', 'lib/safe-next-path.ts',
  'lib/admin-roles.ts', 'lib/admin-capability-gate.ts', 'lib/admin-request-guard.ts', 'lib/site-hosts.ts',
  'lib/admin-json-body.ts', 'lib/booking-ref.ts', 'lib/booking-ref-normalize.ts', 'lib/deploy-env.ts', 'lib/checkin-testing/env.ts', 'lib/fixture-route-guard.ts', 'lib/tickets-constants.ts',
  // The online door, to prove it refuses a voided ticket in the right place.
  'app/api/admin/checkin/route.ts', 'lib/checkin.ts', 'lib/checkin-day-policy.ts', 'lib/checkin-test-ticket-guard.ts',
  'lib/checkin-audit.ts', 'components/admin/DoorResultBanner.tsx', 'lib/show-days.ts',
  'lib/show-window-lookup.ts', 'lib/show-resolution.ts',
  // The online admit now writes through the offline batch's shared admit-write.
  'lib/door-offline/admit-write.ts', 'lib/door-offline/offline-audit.ts', 'lib/door-offline/attempt-store.ts',
]);

const WINDOW = { startDate: new Date('2027-09-22T22:00:00.000Z'), endDate: new Date('2027-09-26T21:59:59.000Z') };
const NOW = '2027-09-24T08:00:00.000Z';
const SERVER_TIMESTAMP = Object.freeze({ sentinel: 'serverTimestamp' });

class FakeTimestamp {
  constructor(readonly ms: number) {}
  toDate(): Date { return new Date(this.ms); }
  toMillis(): number { return this.ms; }
  static fromDate(date: Date): FakeTimestamp { return new FakeTimestamp(date.getTime()); }
  static now(): FakeTimestamp { return new FakeTimestamp(new Date(NOW).getTime()); }
}

interface Fake {
  tickets: Map<string, Json>;
  voids: Json[];
  /** Per transaction: the writes it issued, applied only if the body finished. */
  transactions: { updates: { collection: string; id: string; patch: Json }[]; creates: { collection: string; data: Json }[] }[];
  collectionsTouched: Set<string>;
  sessionCalls: number;
  audits: Json[];
  checkinAttempts: Json[];
}

function newFake(): Fake {
  return { tickets: new Map(), voids: [], transactions: [], collectionsTouched: new Set(), sessionCalls: 0, audits: [], checkinAttempts: [] };
}

function fakeDb(fake: Fake): Json {
  const db: Json = {
    collection: (name: string) => {
      fake.collectionsTouched.add(name);
      if (name === 'tickets') {
        const query = (ref: string | null): Json => ({
          where: (field: string, op: string, value: string) => {
            assert.equal(field, 'bookingRef');
            assert.equal(op, '==');
            return query(value);
          },
          limit: () => query(ref),
          _ref: ref,
          doc: (id: string) => ({ collection: 'tickets', id }),
        });
        return query(null);
      }
      assert.equal(name, 'ticketVoids', `unexpected collection ${name}`);
      return { doc: () => ({ collection: 'ticketVoids', id: `void-${fake.voids.length + 1}` }) };
    },
    runTransaction: async (body: (tx: Json) => Promise<unknown>) => {
      const record = { updates: [] as { collection: string; id: string; patch: Json }[], creates: [] as { collection: string; data: Json }[] };
      const tx = {
        get: async (query: { _ref: string | null }) => {
          const hit = [...fake.tickets.entries()].find(([, data]) => data['bookingRef'] === query._ref);
          return hit
            ? { empty: false, docs: [{ id: hit[0], ref: { collection: 'tickets', id: hit[0] }, data: () => JSON.parse(JSON.stringify(hit[1], (_k, v: unknown) => v)) as Json }] }
            : { empty: true, docs: [] };
        },
        update: (ref: { collection: string; id: string }, patch: Json) => { record.updates.push({ collection: ref.collection, id: ref.id, patch }); },
        create: (ref: { collection: string }, data: Json) => { record.creates.push({ collection: ref.collection, data }); },
      };
      const result = await body(tx);
      fake.transactions.push(record);
      for (const update of record.updates) Object.assign(fake.tickets.get(update.id) as Json, update.patch);
      for (const create of record.creates) fake.voids.push(create.data);
      return result;
    },
  };
  return db;
}

interface Options {
  fake: Fake;
  session?: Json;
  /** Role names on the token (real role table). Empty array is a legacy no-roles admin. */
  roles?: string[];
  /** The environment the strict host resolver reports for the request; the default is the live site. */
  hostEnv?: 'live' | 'beta' | 'local' | 'unknown';
}

function makeLoader({ fake, session, roles = ['manager'], hostEnv = 'live' }: Options): (relative: string) => Json {
  const cache = new Map<string, { exports: Json }>();
  const nodeRequire = require;
  const db = fakeDb(fake);
  const token = { uid: 'staff-uid', email: 'staff@example.test', role: roles };
  const stubs: Record<string, unknown> = {
    'firebase-admin/firestore': {
      getFirestore: () => db, Timestamp: FakeTimestamp, FieldValue: { serverTimestamp: () => SERVER_TIMESTAMP },
    },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    // The request's environment, from the strict host resolver; the default rows run as the live site.
    '@/lib/request-deploy-env': { hostContextOfHeaders: () => ({ env: hostEnv }) },
    // The door-testing switch is outside these tests: the capability gate reads it, and it is always off here.
    '@/lib/checkin-testing/request': { checkinTestingOnForCapability: async () => false, checkinTestingOnForRequest: async () => false, deployEnvForHeaders: () => hostEnv },
    // Door-test tickets are outside these tests; a call into either would mean the route took the test path.
    '@/lib/checkin-testing/test-audit': { recordDoorTestAttempt: async () => { throw new Error('door-test audit reached from a void test'); } },
    '@/lib/checkin-testing/test-checkin': { checkInTestTicket: async () => { throw new Error('door-test admit reached from a void test'); } },
    'next/navigation': { redirect: () => undefined, notFound: () => undefined },
    // The guard reads the proxy's path header only on the signed-out redirect; no void row signs out.
    'next/headers': { headers: async () => new Headers() },
    '@/lib/admin-auth': {
      getAdminSession: async () => { fake.sessionCalls += 1; return session ?? { ok: true, decodedToken: token }; },
      isAdminToken: () => true,
      // The real role table decides; a token with no roles holds nothing here (the strict, no-fallback path).
      hasCapability: (decoded: { role?: string[] }, _show: string, capability: string) => {
        const table = (loadModule('lib/admin-roles.ts') as { ROLE_TO_CAPABILITIES: Record<string, Set<string>> }).ROLE_TO_CAPABILITIES;
        return (decoded.role ?? []).some((name) => table[name]?.has(capability) === true);
      },
    },
    '../sanity/lib/client': { client: null },
    '../sanity/queries': {},
    '@/lib/checkin-context': { getCheckinContext: async () => ({ window: WINDOW, daySelectionTypes: [], excludedDaysByType: {} }) },
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({ addCheckinAttempt: async (record: Json) => { fake.checkinAttempts.push(record); return { id: 'a' }; } }) },
    '@/lib/checkin-unauth-audit': { auditNotAuthorizedAttempt: async (input: Json) => { fake.audits.push(input); return true; } },
    'node:crypto': nodeRequire('node:crypto'),
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    'react/jsx-runtime': nodeRequire('react/jsx-runtime'),
  };
  const loadModule = (relative: string): Json => {
    assert.ok(ALLOWED.has(relative), `Unapproved module: ${relative}`);
    const hit = cache.get(relative);
    if (hit) return hit.exports;
    const loaded = { exports: {} as Json };
    cache.set(relative, loaded);
    const source = readFileSync(path.join(root, relative), 'utf8');
    const code = tsc.transpileModule(source, { compilerOptions: { module: tsc.ModuleKind.CommonJS, target: tsc.ScriptTarget.ES2022, jsx: tsc.JsxEmit.ReactJSX } }).outputText;
    const resolve = (name: string): unknown => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      let target = name.startsWith('@/') ? name.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!/\.tsx?$/.test(target)) target += '.ts';
      return loadModule(target);
    };
    class PinnedDate extends Date {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(NOW);
        else super(...(args as [number])); // test double: forwards whatever the module under test passes
      }
      static now(): number { return new Date(NOW).getTime(); }
      static [Symbol.hasInstance](value: unknown): boolean { return Object.prototype.toString.call(value) === '[object Date]'; }
    }
    vm.runInNewContext(code, {
      module: loaded, exports: loaded.exports, require: resolve, console: { ...console, error: process.env.DEBUG_VOID ? console.error : () => undefined },
      Date: PinnedDate, process: { env: { NODE_ENV: 'test', K_SERVICE: 'hosted-harness' } }, URL, TextEncoder, Uint8Array,
    }, { filename: relative, timeout: 10_000 });
    if (relative === 'lib/show-window-lookup.ts') {
      // The window comes from the fixture, not Sanity; computeShowDays stays the real function.
      loaded.exports['resolveShowWindowLookupStrict'] = async () => () => WINDOW;
      loaded.exports['resolveShowWindowLookup'] = async () => () => WINDOW;
    }
    return loaded.exports;
  };
  return loadModule;
}

type Handler = (request: Request) => Promise<Response>;

async function postVoid(options: Options, body: unknown, headers: Record<string, string> = {}, raw?: string): Promise<{ response: Response; body: Json }> {
  const route = makeLoader(options)('app/api/admin/tickets/void/route.ts') as { POST: Handler };
  const response = await route.POST(new Request('http://fixture.invalid/api/admin/tickets/void', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw ?? JSON.stringify(body),
  }));
  return { response, body: (await response.json()) as Json };
}

async function scan(options: Options, bookingRef: string): Promise<{ response: Response; body: Json }> {
  const route = makeLoader(options)('app/api/admin/checkin/route.ts') as { POST: Handler };
  const response = await route.POST(new Request('http://fixture.invalid/api/admin/checkin', { method: 'POST', body: JSON.stringify({ bookingRef }) }));
  return { response, body: (await response.json()) as Json };
}

const REF = 'SAOC-2027-ABCDEFGHJKMN';
const OTHER_REF = 'SAOC-2027-PQRSTVWXYZ23';

function seed(fake: Fake, patch: Json = {}, id = 't1', ref = REF): void {
  fake.tickets.set(id, {
    bookingRef: ref, showId: 'nationalShow', status: 'paid', ticketType: 'vip', chosenDay: null,
    attendeeName: 'Zelda Quillfeather', attendeeEmail: 'zelda@example.invalid', amount: 100,
    purchasedAt: new FakeTimestamp(0), checkedInAt: null, orderId: 'order-1', m_payment_id: ref, pf_payment_id: 'gw-1',
    issuedInTestMode: false, ...patch,
  });
}

const snapshot = (fake: Fake): string => JSON.stringify([...fake.tickets.entries()]);

describe('F6 void a refunded ticket (V1-V3)', () => {
  test('V1: door-staff is refused 403 with no read or write; unauthenticated is 401; invalid and unverified sessions are refused', async () => {
    const fake = newFake();
    seed(fake);
    const before = snapshot(fake);
    const staff = await postVoid({ fake, roles: ['door-staff'] }, { bookingRef: REF });
    assert.equal(staff.response.status, 403);
    assert.deepEqual(staff.body, { error: 'Forbidden' });
    for (const [reason, status] of [['no-session', 401], ['invalid-session', 401], ['unverified-email', 403], ['not-admin', 403]] as const) {
      const refused = await postVoid({ fake, session: { ok: false, reason } }, { bookingRef: REF });
      assert.equal(refused.response.status, status, reason);
      assert.deepEqual(refused.body, { error: status === 401 ? 'Unauthorized' : 'Forbidden' }, reason);
    }
    assert.equal(fake.transactions.length, 0, 'no transaction ran');
    assert.equal(fake.collectionsTouched.size, 0, 'no collection was even opened');
    assert.equal(snapshot(fake), before);
    assert.equal(fake.voids.length, 0);
  });

  test('V1b: a legacy admin with no roles is refused (strict capability, as the comp route)', async () => {
    const fake = newFake();
    seed(fake);
    const refused = await postVoid({ fake, roles: [] }, { bookingRef: REF });
    assert.equal(refused.response.status, 403);
    assert.equal(fake.transactions.length, 0);
  });

  test('V1c: a cross-site POST is refused 403 before the session is consulted', async () => {
    const cases: Record<string, string>[] = [{ 'sec-fetch-site': 'cross-site' }, { origin: 'https://evil.example' }, { origin: 'null' }];
    for (const headers of cases) {
      const fake = newFake();
      seed(fake);
      const refused = await postVoid({ fake }, { bookingRef: REF }, headers);
      assert.equal(refused.response.status, 403, JSON.stringify(headers));
      assert.equal(fake.sessionCalls, 0, 'refused before auth');
      assert.equal(fake.transactions.length, 0);
    }
    const ok = await postVoid({ fake: (() => { const f = newFake(); seed(f); return f; })() }, { bookingRef: REF }, { 'sec-fetch-site': 'same-origin' });
    assert.equal(ok.response.status, 200, 'same-origin passes');
  });

  test('V2: manager and owner void a paid ticket: four fields in ONE transaction update plus one ticketVoids record', async () => {
    for (const role of ['manager', 'owner']) {
      const fake = newFake();
      seed(fake);
      const before = JSON.parse(JSON.stringify(fake.tickets.get('t1'))) as Json;
      const { response, body } = await postVoid({ fake, roles: [role] }, { bookingRef: REF, reason: '  Refunded in the Ozow portal  ' });
      assert.equal(response.status, 200, role);
      assert.deepEqual(body, { success: true, bookingRef: REF, alreadyVoided: false });
      assert.equal(fake.transactions.length, 1, 'exactly one transaction');
      const tx = fake.transactions[0];
      assert.equal(tx?.updates.length, 1, 'the ticket is updated once');
      assert.equal(tx?.updates[0]?.collection, 'tickets');
      const patch = tx?.updates[0]?.patch ?? {};
      assert.deepEqual(Object.keys(patch).sort(), ['doorUpdatedAt', 'voidReason', 'voidedAt', 'voidedByUid']);
      assert.equal(patch['doorUpdatedAt'], SERVER_TIMESTAMP, 'doorUpdatedAt is a server timestamp, not the app clock');
      assert.equal((patch['voidedAt'] as FakeTimestamp).ms, new Date(NOW).getTime());
      assert.equal(patch['voidedByUid'], 'staff-uid');
      assert.equal(patch['voidReason'], 'Refunded in the Ozow portal');
      const after = fake.tickets.get('t1') as Json;
      assert.equal(after['status'], 'paid', 'status unchanged');
      for (const key of Object.keys(before)) assert.equal(JSON.stringify(after[key]), JSON.stringify(before[key]), `${key} unchanged (no payment or order field moves)`);
      assert.deepEqual(Object.keys(after).sort(), [...Object.keys(before), 'doorUpdatedAt', 'voidReason', 'voidedAt', 'voidedByUid'].sort());
      assert.equal(tx?.creates.length, 1, 'one append-only audit record, in the same transaction');
      assert.equal(tx?.creates[0]?.collection, 'ticketVoids');
      const record = fake.voids[0] ?? {};
      assert.equal(record['ticketId'], 't1');
      assert.equal(record['bookingRef'], REF);
      assert.equal(record['voidedByUid'], 'staff-uid');
      assert.equal(record['reason'], 'Refunded in the Ozow portal');
      assert.equal(record['orderId'], 'order-1');
      assert.ok(!Object.values(record).includes(undefined), 'no undefined reaches Firestore');
      assert.deepEqual([...fake.collectionsTouched].sort(), ['ticketVoids', 'tickets'], 'orders and payments are never opened');
    }
  });

  test('V2b: a second void is idempotent: 200 alreadyVoided, no write, original voidedAt and no second audit record', async () => {
    const fake = newFake();
    seed(fake);
    await postVoid({ fake }, { bookingRef: REF, reason: 'first' });
    const afterFirst = snapshot(fake);
    fake.transactions.length = 0;
    const second = await postVoid({ fake, roles: ['owner'] }, { bookingRef: REF, reason: 'second' });
    assert.equal(second.response.status, 200);
    assert.deepEqual(second.body, { success: true, bookingRef: REF, alreadyVoided: true });
    assert.equal(fake.transactions[0]?.updates.length, 0);
    assert.equal(fake.transactions[0]?.creates.length, 0);
    assert.equal(snapshot(fake), afterFirst);
    assert.equal(fake.voids.length, 1);
  });

  test('V2c: voidable statuses are paid, checked-in, refunded and cancelled; a reserved ticket is 409 not-voidable and untouched', async () => {
    for (const status of ['paid', 'checked-in', 'refunded', 'cancelled']) {
      const fake = newFake();
      seed(fake, { status });
      assert.equal((await postVoid({ fake }, { bookingRef: REF })).response.status, 200, status);
    }
    for (const status of ['reserved', 'pending', undefined]) {
      const fake = newFake();
      seed(fake, { status });
      const before = snapshot(fake);
      const refused = await postVoid({ fake }, { bookingRef: REF });
      assert.equal(refused.response.status, 409, String(status));
      assert.deepEqual(refused.body, { code: 'not-voidable' });
      assert.equal(snapshot(fake), before);
      assert.equal(fake.voids.length, 0);
    }
  });

  test('V2d: an unknown reference and another show\'s reference both answer the door\'s own 404 "Ticket not found", identically', async () => {
    const fake = newFake();
    seed(fake, { showId: 'other-show' }, 't9', OTHER_REF);
    const unknown = await postVoid({ fake }, { bookingRef: 'SAOC-2027-2222222222AA' });
    const elsewhere = await postVoid({ fake }, { bookingRef: OTHER_REF });
    assert.equal(unknown.response.status, 404);
    assert.deepEqual(unknown.body, { error: 'Ticket not found' });
    assert.deepEqual(elsewhere.body, unknown.body, 'no probing which references exist for other shows');
    assert.equal(elsewhere.response.status, 404);
    assert.equal(fake.tickets.get('t9')?.['voidedAt'], undefined);
    const door = await scan({ fake }, 'SAOC-2027-2222222222AA');
    assert.equal(door.response.status, 404);
    assert.equal(door.body['error'], unknown.body['error'], 'the same sentence as the online door');
  });

  test('V2e: body validation rejects, never repairs: bad JSON, missing or long reference, bad reason; extra fields are ignored', async () => {
    const bad: [string, unknown, string?][] = [
      ['not json', undefined, '{nope'],
      ['array body', ['x']],
      ['missing ref', { reason: 'x' }],
      ['numeric ref', { bookingRef: 123456 }],
      ['blank ref', { bookingRef: '   ' }],
      ['ref over 40', { bookingRef: 'A'.repeat(41) }],
      ['reason not a string', { bookingRef: REF, reason: 5 }],
      ['reason 201 chars', { bookingRef: REF, reason: 'r'.repeat(201) }],
    ];
    for (const [label, body, raw] of bad) {
      const fake = newFake();
      seed(fake);
      const refused = await postVoid({ fake }, body, {}, raw);
      assert.equal(refused.response.status, 400, label);
      assert.equal(fake.transactions.length, 0, label);
    }
    const fake = newFake();
    seed(fake);
    const ok = await postVoid({ fake }, { bookingRef: REF, reason: 'r'.repeat(200), status: 'paid', orderId: 'evil', amount: 0, voidedByUid: 'forged' });
    assert.equal(ok.response.status, 200, '200 characters is allowed');
    const stored = fake.tickets.get('t1') as Json;
    assert.equal(stored['voidedByUid'], 'staff-uid', 'the actor comes from the session, never the body');
    assert.equal(stored['orderId'], 'order-1');
    assert.equal(stored['amount'], 100);
    const blank = newFake();
    seed(blank);
    await postVoid({ fake: blank }, { bookingRef: REF, reason: '   ' });
    assert.equal(blank.tickets.get('t1')?.['voidReason'], null, 'a blank reason is stored as null, not undefined');
  });

  test('V2f: a manually typed reference is normalised (case, spaces) before the lookup, like the door', async () => {
    const fake = newFake();
    seed(fake);
    const { response } = await postVoid({ fake }, { bookingRef: ' saoc-2027-abcdefghjkmn ' });
    assert.equal(response.status, 200);
  });

  test('V3: a voided ticket scanned online is refused with code void and the audit outcome void, with no write', async () => {
    const fake = newFake();
    seed(fake);
    await postVoid({ fake }, { bookingRef: REF });
    const after = snapshot(fake);
    fake.transactions.length = 0;
    const door = await scan({ fake, roles: ['door-staff'] }, REF);
    assert.equal(door.response.status, 403);
    assert.equal(door.body['success'], false);
    assert.equal(door.body['code'], 'void');
    assert.equal(fake.checkinAttempts.length, 1);
    assert.equal(fake.checkinAttempts[0]?.['outcome'], 'void');
    assert.equal(fake.transactions[0]?.updates.length, 0, 'the door writes nothing');
    assert.equal(snapshot(fake), after);
  });

  test('V3b: the void is evaluated after the test-ticket guard and before the day rules, whatever status or days', async () => {
    // Test-issued and voided, live mode: the test-ticket refusal wins.
    const testTicket = newFake();
    seed(testTicket, { issuedInTestMode: true, voidedAt: new FakeTimestamp(1) });
    assert.equal((await scan({ fake: testTicket, hostEnv: 'live' }, REF)).body['code'], 'test_ticket');
    // Voided on a day the ticket would otherwise be refused (a day visitor with another chosen day): void, not wrong_day.
    const wrongDay = newFake();
    seed(wrongDay, { ticketType: 'day-visitor', chosenDay: '2027-09-26', voidedAt: new FakeTimestamp(1) });
    assert.equal((await scan({ fake: wrongDay }, REF)).body['code'], 'void');
    // Voided and already checked in: void, not already-checked-in.
    const checkedIn = newFake();
    seed(checkedIn, { status: 'checked-in', checkedInAt: new FakeTimestamp(1), voidedAt: new FakeTimestamp(1) });
    assert.equal((await scan({ fake: checkedIn }, REF)).body['code'], 'void');
    // An unvoided ticket is unaffected, and voidedAt: null (cleared or never set) is not a void.
    const clean = newFake();
    seed(clean, { voidedAt: null });
    assert.equal((await scan({ fake: clean }, REF)).response.status, 200);
  });
});

describe('Split F5 void by id and the door per host environment (route level)', () => {
  const MISSING = 'SAOC-2027-2222222222AA';

  test('beta: a LIVE ticket answers the same 404 as a missing reference, with no write and no void', async () => {
    const fake = newFake();
    seed(fake, { issuedInTestMode: false });
    const before = snapshot(fake);
    const live = await postVoid({ fake, hostEnv: 'beta' }, { bookingRef: REF });
    const missing = await postVoid({ fake, hostEnv: 'beta' }, { bookingRef: MISSING });
    assert.equal(live.response.status, 404);
    assert.deepEqual(live.body, missing.body);
    assert.equal(fake.voids.length, 0);
    assert.equal(snapshot(fake), before);
  });

  test('beta: a ticket stamped as a test ticket is voided as on any host', async () => {
    const fake = newFake();
    seed(fake, { issuedInTestMode: true });
    const done = await postVoid({ fake, hostEnv: 'beta' }, { bookingRef: REF });
    assert.equal(done.response.status, 200);
    assert.equal(fake.voids.length, 1);
  });

  test('live: a beta (test-stamped) ticket answers 404 and nothing is written', async () => {
    const fake = newFake();
    seed(fake, { issuedInTestMode: true });
    const before = snapshot(fake);
    const refused = await postVoid({ fake, hostEnv: 'live' }, { bookingRef: REF });
    assert.equal(refused.response.status, 404);
    assert.equal(fake.voids.length, 0);
    assert.equal(snapshot(fake), before);
  });

  test('unknown host: every ticket, live or test, answers 404 and nothing is written', async () => {
    for (const stamp of [false, true]) {
      const fake = newFake();
      seed(fake, { issuedInTestMode: stamp });
      const before = snapshot(fake);
      const refused = await postVoid({ fake, hostEnv: 'unknown' }, { bookingRef: REF });
      assert.equal(refused.response.status, 404, `stamp ${String(stamp)}`);
      assert.equal(fake.voids.length, 0);
      assert.equal(snapshot(fake), before);
    }
  });

  test('online door, beta: a LIVE ticket answers the door\'s own 404 "Ticket not found" and nothing is written', async () => {
    const fake = newFake();
    seed(fake, { issuedInTestMode: false });
    const before = snapshot(fake);
    const door = await scan({ fake, roles: ['door-staff'], hostEnv: 'beta' }, REF);
    assert.equal(door.response.status, 404);
    assert.equal(door.body['error'], 'Ticket not found');
    assert.equal(snapshot(fake), before);
  });

  test('online door, unknown host: refused 503 unavailable, nothing written (Split F3 door refusal)', async () => {
    const fake = newFake();
    seed(fake, { issuedInTestMode: false });
    const before = snapshot(fake);
    const door = await scan({ fake, roles: ['door-staff'], hostEnv: 'unknown' }, REF);
    assert.equal(door.response.status, 503);
    assert.equal(door.body['code'], 'unavailable');
    assert.equal(door.body['error'], 'Check-in failed. Please try again.');
    assert.equal(snapshot(fake), before);
  });
});
