/**
 * Door plan route acceptance rows (contract A13), written by the test author, not the dev.
 * Source: .agent/memory/project/specs/offline-door-checkin/goldens/route-behaviour.md.
 *
 * This file holds F1 (valid days) rows VD1-VD7. F2 (SW1-SW12) and F3 (TT1-TT12, PG1-PG4) add
 * their own `describe` blocks below the F1 block; do not edit the F1 block from those branches.
 *
 * Pattern: real source transpiled in memory and run in a vm with only named modules loadable and a
 * fake Firestore / session, as contracts/checks/door-day-aware/admission.test.mjs does. No server,
 * network, build or browser. Run: pnpm exec tsx --test lib/checkin-testing/door-rules-routes.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(__dirname, '../..');

type Json = Record<string, unknown>;
interface Harness {
  response: Response;
  body: Json;
  writes: Json[];
  audits: Json[];
}

const WINDOW = { startDate: new Date('2027-09-22T22:00:00.000Z'), endDate: new Date('2027-09-26T21:59:59.000Z') };
const SHOW_ID_PLACEHOLDER = 'national-show';

function stamp(value: string): Json {
  return { seconds: Math.floor(new Date(value).getTime() / 1000), nanoseconds: 0, toDate: () => new Date(value) };
}

interface LoaderOptions {
  db?: Json;
  audits?: Json[];
  now: string;
  traits?: unknown[];
  traitsFail?: boolean;
  /** The environment the strict host resolver reports for the request; the default is the live site. */
  hostEnv?: 'live' | 'beta' | 'local' | 'unknown';
}

const ALLOWED = new Set([
  'lib/admin-capability-gate.ts', 'lib/checkin.ts', 'lib/checkin-day-policy.ts', 'lib/checkin-context.ts',
  'lib/show-window-lookup.ts', 'lib/show-resolution.ts', 'lib/checkin-test-ticket-guard.ts',
  'lib/checkin-audit.ts', 'lib/tickets-constants.ts', 'lib/booking-ref.ts', 'lib/admin-request-guard.ts',
  'lib/site-hosts.ts', 'lib/admin-json-body.ts', 'app/api/admin/checkin/route.ts',
  'components/admin/DoorResultBanner.tsx', 'sanity/queries.ts', 'lib/show-days.ts', 'lib/booking-ref-normalize.ts', 'lib/deploy-env.ts', 'lib/checkin-testing/env.ts', 'lib/fixture-route-guard.ts',
  'lib/door-offline/admit-write.ts', 'lib/door-offline/offline-audit.ts', 'lib/door-offline/attempt-store.ts',
  // Split F5 (DR4): the door classifies a ticket by its environment stamp.
  'lib/deploy-env.ts',
]);

// Returns a module loader over the real repo source. Only ALLOWED files and the stubs below load.
function makeLoader({ db, audits = [], now, traits = [], traitsFail = false, hostEnv = 'live' }: LoaderOptions): (relative: string) => Json {
  const cache = new Map<string, { exports: Json }>();
  const nodeRequire = require;
  const stubs: Record<string, unknown> = {
    'firebase-admin/firestore': { getFirestore: () => db, FieldValue: { serverTimestamp: () => ({ sentinel: 'serverTimestamp' }) }, Timestamp: { now: () => stamp(now), fromDate: (d: Date) => stamp(d.toISOString()) } },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    // The request's environment, from the strict host resolver; the default rows run as the live site.
    '@/lib/request-deploy-env': { hostContextOfHeaders: () => ({ env: hostEnv }) },
    '@/lib/ticketing-test-mode': { isTicketingTestMode: () => true },
    '@/lib/ticket-issuance-mode': { isIssuanceTestMode: () => true },
    '@/lib/admin-auth': { getAdminSession: async () => ({ ok: true, decodedToken: { uid: 'staff' } }), isAdminToken: () => true, hasCapability: () => true },
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({ addCheckinAttempt: async (record: Json) => { audits.push(record); return { id: 'audit' }; } }) },
    '@/lib/checkin-unauth-audit': { auditNotAuthorizedAttempt: async () => true },
    // The testing switch is door-test territory (F3); these rows are about the real-ticket rules, so it is off.
    '@/lib/checkin-testing/request': { checkinTestingOnForCapability: async () => false, deployEnvForHeaders: () => hostEnv },
    '@/lib/checkin-testing/test-audit': { recordDoorTestAttempt: async () => { throw new Error('door-test path is outside these rows'); } },
    '@/lib/checkin-testing/test-checkin': { checkInTestTicket: async () => { throw new Error('door-test path is outside these rows'); } },
    'node:crypto': nodeRequire('node:crypto'),
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    'react/jsx-runtime': nodeRequire('react/jsx-runtime'),
    '@/sanity/lib/client': { client: { fetch: async (query: string) => {
      assert.equal(query, (loadModule('sanity/queries.ts') as { ticketTypeScheduleTraitsQuery: string }).ticketTypeScheduleTraitsQuery, 'the real traits query is used');
      if (traitsFail) throw new Error('traits unavailable');
      return traits;
    } } },
    '@/sanity/queries': undefined,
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
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const resolve = (name: string): unknown => {
      if (name === '@/sanity/queries') return loadModule('sanity/queries.ts');
      if (Object.hasOwn(stubs, name) && stubs[name] !== undefined) return stubs[name];
      let target = name.startsWith('@/') ? name.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!/\.tsx?$/.test(target)) target += '.ts';
      return loadModule(target);
    };
    vm.runInNewContext(code, { module: loaded, exports: loaded.exports, require: resolve, console: { ...console, error: () => undefined }, Date, process: { env: { K_SERVICE: 'hosted-harness' } } }, { filename: relative, timeout: 5000 });
    if (relative === 'lib/show-window-lookup.ts') {
      // The window comes from the fixture, not Sanity; computeShowDays stays the real function.
      loaded.exports['resolveShowWindowLookupStrict'] = async () => () => WINDOW;
      loaded.exports['resolveShowWindowLookup'] = async () => () => WINDOW;
    }
    if (relative === 'lib/checkin.ts') {
      const real = loaded.exports['checkInByBookingRef'] as (ref: string, deps: Json) => Promise<unknown>;
      // The injected clock; the context is the REAL getCheckinContext over the fake traits fetch.
      loaded.exports['checkInByBookingRef'] = (ref: string) => real(ref, { now: () => new Date(now) });
    }
    return loaded.exports;
  }
  return loadModule;
}

interface Scan {
  ticket: Json;
  now: string;
  traits?: unknown[];
  traitsFail?: boolean;
}

async function scan({ ticket, now, traits = [], traitsFail = false }: Scan): Promise<Harness> {
  const audits: Json[] = [];
  const writes: Json[] = [];
  const data: Json = { bookingRef: 'ref', showId: SHOW_ID_PLACEHOLDER, attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', ticketType: 'vip', status: 'paid', amount: 100, purchasedAt: stamp('2027-01-01T00:00:00Z'), checkedInAt: null, orderId: 'order', issuedInTestMode: false, ...ticket };
  if (typeof data['checkedInAt'] === 'string') data['checkedInAt'] = stamp(data['checkedInAt']);
  const query = { where: () => query, limit: () => query };
  const db = {
    collection: () => query,
    runTransaction: async (fn: (tx: Json) => Promise<unknown>) => {
      const pending: Json[] = [];
      const tx = {
        get: async () => ({ empty: false, docs: [{ id: 'ticket', ref: { id: 'ticket' }, data: () => data }] }),
        update: (_ref: unknown, patch: Json) => { pending.push(patch); },
      };
      const result = await fn(tx);
      writes.push(...pending);
      return result;
    },
  };
  const load = makeLoader({ db, audits, now, traits, traitsFail });
  data['showId'] = (load('lib/tickets-constants.ts') as { NATIONAL_SHOW_ID: string }).NATIONAL_SHOW_ID;
  const before = JSON.stringify(data);
  const route = load('app/api/admin/checkin/route.ts') as { POST: (request: Request) => Promise<Response> };
  const response = await route.POST(new Request('http://fixture.invalid/api/admin/checkin', { method: 'POST', body: JSON.stringify({ bookingRef: 'ref' }) }));
  assert.equal(JSON.stringify(data), before, 'the stored ticket must not be mutated by the read');
  return { response, body: (await response.json()) as Json, writes, audits };
}

const THU = '2027-09-23';
const FRI = '2027-09-24';
const SAT = '2027-09-25';
const SUN = '2027-09-26';
const EXCLUDE = (valid: string[]): string[] => [THU, FRI, SAT, SUN].filter((day) => !valid.includes(day));
const TRAITS = [
  { slug: 'vip', requiresDaySelection: false, excludedDays: EXCLUDE([THU]) },
  { slug: 'speakers-partner', requiresDaySelection: false, excludedDays: EXCLUDE([FRI, SAT]) },
  { slug: 'weekend-pass', requiresDaySelection: false, excludedDays: [THU] },
  { slug: 'field-trip', requiresDaySelection: false },
];

describe('F1 valid days (VD1-VD7)', () => {
  test('VD1: getCheckinContext carries excludedDaysByType for array fields only, via the real query', async () => {
    const load = makeLoader({ now: '2027-09-24T08:00:00Z', traits: TRAITS });
    const context = await (load('lib/checkin-context.ts') as { getCheckinContext: (now: Date) => Promise<{ excludedDaysByType: Record<string, string[]> }> }).getCheckinContext(new Date('2027-09-24T08:00:00Z'));
    assert.deepEqual(Array.from(context.excludedDaysByType['vip'] ?? []), [FRI, SAT, SUN]);
    assert.equal(Object.hasOwn(context.excludedDaysByType, 'field-trip'), false);
  });

  test('VD2: a VIP ticket scanned on Saturday is refused wrong_day and the ticket is untouched', async () => {
    const result = await scan({ ticket: { ticketType: 'vip' }, now: '2027-09-25T08:00:00Z', traits: TRAITS });
    assert.equal(result.response.status, 403);
    assert.equal(result.body['success'], false);
    assert.equal(result.body['code'], 'wrong_day');
    assert.equal(result.writes.length, 0);
    assert.equal(result.audits.length, 1);
    assert.equal(result.audits[0]?.['outcome'], 'wrong_day');
  });

  test('VD3: a Speakers Partner checked in on Friday is admitted again on Saturday with both days recorded', async () => {
    const result = await scan({
      ticket: { ticketType: 'speakers-partner', status: 'checked-in', checkedInAt: '2027-09-24T08:00:00Z', checkIns: { [FRI]: stamp('2027-09-24T08:00:00Z') } },
      now: '2027-09-25T08:00:00Z',
      traits: TRAITS,
    });
    assert.equal(result.response.status, 200);
    assert.equal(result.body['success'], true);
    assert.equal(result.body['firstAdmission'], false);
    assert.equal(result.writes.length, 1);
    const checkIns = result.writes[0]?.['checkIns'] as Json;
    assert.deepEqual(Object.keys(checkIns).sort(), [FRI, SAT]);
  });

  test('VD3b: the same Speakers Partner is refused on Thursday and on Sunday (not a conference day)', async () => {
    for (const now of ['2027-09-23T08:00:00Z', '2027-09-26T08:00:00Z']) {
      const result = await scan({ ticket: { ticketType: 'speakers-partner' }, now, traits: TRAITS });
      assert.equal(result.response.status, 403, now);
      assert.equal(result.body['code'], 'wrong_day', now);
      assert.equal(result.writes.length, 0, now);
    }
  });

  test('VD4: a Weekend Pass on Thursday the 23rd is refused wrong_day', async () => {
    const result = await scan({ ticket: { ticketType: 'weekend-pass' }, now: '2027-09-23T08:00:00Z', traits: TRAITS });
    assert.equal(result.response.status, 403);
    assert.equal(result.body['code'], 'wrong_day');
    assert.equal(result.writes.length, 0);
  });

  test('VD5: when the traits fetch throws the door fails with infra-error, admits nothing and writes nothing', async () => {
    const result = await scan({ ticket: { ticketType: 'speakers-partner' }, now: '2027-09-24T08:00:00Z', traits: TRAITS, traitsFail: true });
    assert.equal(result.response.status, 500);
    assert.equal(result.body['code'], 'infra-error');
    assert.equal(result.body['success'], false);
    assert.equal(result.writes.length, 0);
  });

  test('VD6: ticketTypeScheduleTraitsQuery projects excludedDays alongside slug and requiresDaySelection', () => {
    const load = makeLoader({ now: '2027-09-24T08:00:00Z' });
    const query = (load('sanity/queries.ts') as { ticketTypeScheduleTraitsQuery: string }).ticketTypeScheduleTraitsQuery;
    assert.match(query, /"slug":\s*slug\.current/);
    assert.match(query, /requiresDaySelection/);
    assert.match(query, /\bexcludedDays\b/);
  });

  describe('VD7: readiness script on the R1 fixture (no network)', () => {
    // R1 of goldens/valid-days-vectors.json (today's published types with the table applied), inlined
    // so the committed test does not depend on the untracked spec folder.
    const R1 = [
      { slug: 'vip', active: true, requiresDaySelection: false, excludedDays: [FRI, SAT, SUN] },
      { slug: 'weekend-pass', active: true, requiresDaySelection: false, excludedDays: [THU] },
      { slug: 'day-visitor', active: true, requiresDaySelection: true, excludedDays: [THU] },
      { slug: 'speakers-partner', active: true, requiresDaySelection: false, excludedDays: [THU, SUN] },
      { slug: 'field-trip', active: true, requiresDaySelection: false, excludedDays: null },
      { slug: 'qa-fixture-ticket', active: true, demo: true, requiresDaySelection: false, excludedDays: null },
      { slug: 'adult', active: false, requiresDaySelection: null, excludedDays: null },
    ];
    const script = path.join(root, 'scripts/ops/door-day-readiness.mts');
    const tsx = path.join(root, 'node_modules/.bin/tsx');
    // The proxy points at a closed port: a fixture run must never need the network.
    const run = (types: unknown[]) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'vd7-'));
      const file = path.join(dir, 'fixture.json');
      writeFileSync(file, JSON.stringify({ window: { startDate: WINDOW.startDate.toISOString(), endDate: WINDOW.endDate.toISOString() }, types }));
      return spawnSync(tsx, [script, '--fixture', file], { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' } });
    };

    test('exits 1 and names only field-trip while it has no days', () => {
      const result = run(R1);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /NOT READY: field-trip\s*$/);
      assert.match(result.stdout, /^vip\tfixed-days\t2027-09-23$/m);
      assert.match(result.stdout, /^speakers-partner\tfixed-days\t2027-09-24,2027-09-25\tonce per day$/m);
      assert.doesNotMatch(result.stdout, /qa-fixture-ticket|^adult/m);
    });

    test('exits 0 once field-trip has days', () => {
      const result = run(R1.map((type) => (type.slug === 'field-trip' ? { ...type, excludedDays: [THU, FRI, SUN] } : type)));
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /READY/);
    });

    test('exits 1 for a type that excludes every show day', () => {
      const result = run([{ slug: 'probe-none', active: true, requiresDaySelection: false, excludedDays: [THU, FRI, SAT, SUN] }]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /probe-none/);
    });
  });
});
