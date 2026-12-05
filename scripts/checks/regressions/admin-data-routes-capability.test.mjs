// Regression test: the four admin data routes must check the role capability, not only the
// session. A signed-in admin without the capability gets 403; one with it succeeds. Each route is
// transpiled in memory with its dependencies stubbed; no SDK, network or secrets are touched.
//   node --test scripts/checks/regressions/admin-data-routes-capability.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SESSION_OK = { ok: true, decodedToken: { uid: 'staff' } };

// Records every capability the route asked for; grants only those listed in `granted`.
function capabilityGate(granted, asked) {
  return {
    adminHasCapability: async (_decodedToken, capability) => {
      asked.push(capability);
      return granted.includes(capability);
    },
  };
}

// Pure modules (string and plain-data functions, no I/O, no request scope, read in full) that a route
// may load for real instead of a stub. Nothing that reaches Firestore, next/headers or the
// request is ever listed here: those are stubbed at the boundary.
const PURE_MODULES = {
  '@/lib/booking-ref-normalize': 'lib/booking-ref-normalize.ts',
  '@/lib/door-offline/offline-audit': 'lib/door-offline/offline-audit.ts',
  // No imports; its only process.env read sits inside originsFor('local'), which no route here calls.
  '@/lib/deploy-env': 'lib/deploy-env.ts',
  // No imports, no I/O: the derivation of the admin ticket label from stored fields.
  '@/lib/admin-ticket-status': 'lib/admin-ticket-status.ts',
};

function loadRoute(file, stubs) {
  const cache = new Map();
  const load = (relative) => {
    if (cache.has(relative)) return cache.get(relative).exports;
    const source = readFileSync(path.join(ROOT, relative), 'utf8');
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const loaded = { exports: {} };
    cache.set(relative, loaded);
    const resolve = (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      // offline-audit.ts imports the audit builder relatively; same stub as its alias spelling.
      if (name === '../checkin-audit' && Object.hasOwn(stubs, '@/lib/checkin-audit')) return stubs['@/lib/checkin-audit'];
      assert.ok(Object.hasOwn(PURE_MODULES, name), `Unapproved module: ${name}`);
      return load(PURE_MODULES[name]);
    };
    vm.runInNewContext(
      code,
      { module: loaded, exports: loaded.exports, require: resolve, Response, String, Array, Date, Object, RegExp, console },
      { filename: relative, timeout: 5000 },
    );
    return loaded.exports;
  };
  return load(file);
}

const jsonResponse = (body, init) => new Response(JSON.stringify(body), init);
const emptyDb = { collection: () => ({ get: async () => ({ docs: [] }), count: () => ({}) }) };

// lib/deploy-env.ts is pure (host name to environment, no imports, no I/O), so the real module loads.
const realDeployEnv = loadRoute('lib/deploy-env.ts', {});
// lib/request-deploy-env.ts reads the request headers, so it is stubbed as the environment under test.
const requestDeployEnvStub = { hostContextOfHeaders: () => ({ env: 'live', site: 'saoc' }) };
const requestWithHeaders = { headers: new Headers(), nextUrl: { searchParams: new URLSearchParams() } };

const baseStubs = (gate, session = SESSION_OK) => ({
  '@/lib/deploy-env': realDeployEnv,
  '@/lib/request-deploy-env': requestDeployEnvStub,
  'firebase-admin/firestore': { getFirestore: () => emptyDb },
  'next/server': { NextResponse: { json: jsonResponse } },
  '@/lib/admin-auth': { getAdminSession: async () => session },
  '@/lib/admin-capability-gate': gate,
  '@/lib/firebase-admin': { initAdmin: () => ({}) },
});

test('export-csv: 403 without export-buyer-data, 200 with it', async () => {
  const stubs = (gate) => ({
    ...baseStubs(gate),
    '@/lib/csv-field': { csvField: (value) => value, CSV_BYTE_ORDER_MARK: '\uFEFF' },
    '@/lib/admin-format': { formatAdminDateTime: (value) => String(value) },
    '@/lib/registration': { formatDietary: () => '' },
    // The order lookup is Firestore I/O, stubbed at the boundary: no verdicts, stored status kept.
    '@/lib/admin-ticket-status-server': {
      fetchOrderVerdicts: async () => new Map(),
      displayStatusForTicket: (data) => ({ state: data.status, label: data.status, reason: null }),
    },
  });
  const asked = [];
  const denied = loadRoute('app/api/admin/export-csv/route.ts', stubs(capabilityGate([], asked)));
  const refused = await denied.GET(requestWithHeaders);
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(asked, ['export-buyer-data']);

  const allowed = loadRoute(
    'app/api/admin/export-csv/route.ts',
    stubs(capabilityGate(['export-buyer-data'], [])),
  );
  assert.equal((await allowed.GET(requestWithHeaders)).status, 200);
});

test('tickets list: 403 without search-buyers, 200 with it', async () => {
  const asked = [];
  const denied = loadRoute('app/api/admin/tickets/route.ts', baseStubs(capabilityGate([], asked)));
  const refused = await denied.GET(requestWithHeaders);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: 'Forbidden' });
  assert.deepEqual(asked, ['search-buyers']);

  const allowed = loadRoute(
    'app/api/admin/tickets/route.ts',
    baseStubs(capabilityGate(['search-buyers'], [])),
  );
  assert.equal((await allowed.GET(requestWithHeaders)).status, 200);
});

test('newsletter export: the route asks for export-buyer-data', async () => {
  const asked = [];
  const stubs = (granted) => ({
    'next/server': {},
    '@/lib/admin-auth': { getAdminSession: async () => SESSION_OK },
    '@/lib/admin-capability-gate': capabilityGate(granted, asked),
    '@/lib/newsletter-handler': {
      // Runs the route's own hasCapability dep, the way the real handler does after the session.
      handleNewsletterExport: async (deps) => {
        const session = await deps.getSession();
        const permitted = await deps.hasCapability(session.decodedToken);
        return { status: permitted ? 200 : 403, body: '', headers: {} };
      },
    },
    '@/lib/newsletter-preferences': { NEWSLETTER_LIST_FILTERS: ['all'] },
    '@/lib/newsletter-store': { listAllSubscribers: async () => [] },
    '@/lib/request-deploy-env': requestDeployEnvStub,
    // Reads request headers, so it is stubbed with the fixed origins of the environment under test.
    '@/lib/request-origins': {
      requestOrigins: () => ({ env: 'live', saoc: 'https://saoc.test', nos: 'https://nos.test' }),
    },
  });
  const request = { nextUrl: { searchParams: new URLSearchParams() } };

  const denied = loadRoute('app/api/admin/newsletter/export-csv/route.ts', stubs([]));
  assert.equal((await denied.GET(request)).status, 403);
  assert.deepEqual(asked, ['export-buyer-data']);

  const allowed = loadRoute('app/api/admin/newsletter/export-csv/route.ts', stubs(['export-buyer-data']));
  assert.equal((await allowed.GET(request)).status, 200);
});

test('checkin: 403 and an audit record without scan-checkin, admission proceeds with it', async () => {
  const audits = [];
  const stubs = (granted, asked) => ({
    '@/lib/deploy-env': realDeployEnv,
    '@/lib/request-deploy-env': requestDeployEnvStub,
    'next/server': { NextResponse: { json: jsonResponse } },
    '@/lib/admin-auth': { getAdminSession: async () => SESSION_OK },
    '@/lib/admin-capability-gate': capabilityGate(granted, asked),
    '@/lib/checkin': {
      checkInByBookingRef: async () => ({
        ok: true,
        firstAdmission: true,
        ticket: { bookingRef: 'REF', showId: 'show', orderId: 'order' },
      }),
    },
    '@/lib/checkin-audit': {
      recordCheckinAttempt: async (_store, attempt) => {
        audits.push(attempt.outcome);
        return { recorded: true };
      },
      logAuditWriteFailure: () => {},
    },
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({}) },
    // The refusal audit goes through the limiter helper; recording its label here (and not
    // via recordCheckinAttempt) proves the route calls it instead of writing unconditionally.
    '@/lib/checkin-unauth-audit': {
      auditNotAuthorizedAttempt: async ({ headers, store, error }) => {
        assert.equal(headers, request.headers);
        assert.ok(store);
        audits.push(`limited:${error}`);
      },
    },
    '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'show' },
    // Boundary stubs for what the route now also imports. The door-testing switch and request
    // scope live in request.ts, the event-id store and binding in Firestore: all stubbed, testing off.
    '@/lib/checkin-testing/request': { deployEnvForHeaders: () => 'live' },
    // env.ts reads the process environment (isHostedRuntime); only its pure narrowing is needed here.
    '@/lib/checkin-testing/env': { isStoredEnv: (env) => env !== 'unknown' },
    '@/lib/checkin-testing/test-audit': { recordDoorTestAttempt: async () => { throw new Error('door-test audit reached'); } },
    '@/lib/checkin-testing/test-checkin': { checkInTestTicket: async () => { throw new Error('door-test admit reached'); } },
    '@/lib/door-offline/attempt-store': { createAttemptWithId: async () => { throw new Error('event-id store reached'); } },
    '@/lib/door-offline/admit-write': { EVENT_ID_CONFLICT: 'event-id-conflict' },
    // The cross-site guard and body reader have their own tests (lib/admin-request-guard.test.ts,
    // lib/admin-json-body.test.ts).
    '@/lib/admin-request-guard': { refuseCrossSiteAdminRequest: () => null },
    '@/lib/admin-json-body': {
      readAdminJsonObject: async (req) => ({ ok: true, body: await req.json() }),
    },
  });
  const request = { headers: new Headers(), json: async () => ({ bookingRef: 'REF' }) };

  const asked = [];
  const denied = loadRoute('app/api/admin/checkin/route.ts', stubs([], asked));
  const refused = await denied.POST(request);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { success: false, code: 'not-authorized', error: 'Forbidden' });
  assert.deepEqual(asked, ['scan-checkin']);
  assert.deepEqual(audits, ['limited:Forbidden']);

  const allowed = loadRoute('app/api/admin/checkin/route.ts', stubs(['scan-checkin'], []));
  const admitted = await allowed.POST(request);
  assert.equal(admitted.status, 200);
  assert.equal((await admitted.json()).success, true);
  assert.deepEqual(audits, ['limited:Forbidden', 'admit']);
});

// The merged check-in route keeps BOTH sides: a scanned test reference is normalised and routed to the
// door-test path (never the real one), AND the phone's event id is carried into whichever path decides.
// One test per side, so dropping either line fails exactly that side.
function checkinCalls() {
  const calls = { real: [], test: [], audits: [] };
  const stubs = {
    'next/server': { NextResponse: { json: jsonResponse } },
    '@/lib/admin-auth': { getAdminSession: async () => SESSION_OK },
    '@/lib/admin-capability-gate': capabilityGate(['scan-checkin'], []),
    '@/lib/checkin': {
      REFUSALS: { test_ticket: { error: 'refused', httpStatus: 409 } },
      checkInByBookingRef: async (ref, env, options) => {
        calls.real.push({ ref, env, options });
        return { ok: true, firstAdmission: true, day: '2027-09-24', ticket: { bookingRef: ref, showId: 'show', orderId: 'order' } };
      },
    },
    '@/lib/checkin-audit': {
      recordCheckinAttempt: async (_store, attempt) => (calls.audits.push(attempt.outcome), { recorded: true }),
      logAuditWriteFailure: () => {},
    },
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({}) },
    '@/lib/checkin-unauth-audit': { auditNotAuthorizedAttempt: async () => {} },
    '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'show' },
    '@/lib/checkin-testing/request': { deployEnvForHeaders: () => 'beta' },
    '@/lib/deploy-env': realDeployEnv,
    '@/lib/request-deploy-env': { hostContextOfHeaders: () => ({ env: 'beta', site: 'saoc' }) },
    '@/lib/checkin-testing/env': { isStoredEnv: (env) => env !== 'unknown' },
    '@/lib/checkin-testing/test-audit': { recordDoorTestAttempt: async (input) => { calls.audits.push(`test:${input.outcome}`); } },
    '@/lib/checkin-testing/test-checkin': {
      checkInTestTicket: async (ref, env, _now, options) => {
        calls.test.push({ ref, env, options });
        return { ok: true, firstAdmission: true, ticket: { bookingRef: ref } };
      },
    },
    '@/lib/door-offline/attempt-store': { createAttemptWithId: async () => {} },
    '@/lib/door-offline/admit-write': { EVENT_ID_CONFLICT: 'event-id-conflict' },
    '@/lib/admin-request-guard': { refuseCrossSiteAdminRequest: () => null },
    '@/lib/admin-json-body': { readAdminJsonObject: async (req) => ({ ok: true, body: await req.json() }) },
  };
  return { calls, route: loadRoute('app/api/admin/checkin/route.ts', stubs) };
}
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const scanBody = (body) => ({ headers: new Headers(), json: async () => body });

test('checkin merge, routing side: a test reference is normalised and decided on the door-test path only', async () => {
  const { calls, route } = checkinCalls();
  const response = await route.POST(scanBody({ bookingRef: '  test-2027-abcdefghjkmo  ' }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).test, true);
  assert.equal(calls.real.length, 0, 'a test reference never reaches the real path');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.test.map((call) => [call.ref, call.env]))), [['TEST-2027-ABCDEFGHJKM0', 'beta']]);
  assert.deepEqual([...calls.audits], ['test:admit']);
});

test('checkin merge, event id side: the phone event id is carried into the real path and the test path', async () => {
  const real = checkinCalls();
  assert.equal((await real.route.POST(scanBody({ bookingRef: 'SAOC-2027-ABCDEFGHJKMN', eventId: EVENT_ID }))).status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(real.calls.real.map((call) => ({ ...call.options, env: call.env })))), [{ eventId: EVENT_ID, env: 'beta' }]);
  assert.equal(real.calls.test.length, 0);

  const test_ = checkinCalls();
  assert.equal((await test_.route.POST(scanBody({ bookingRef: 'TEST-2027-ABCDEFGHJKMN', eventId: EVENT_ID }))).status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(test_.calls.test.map((call) => call.options))), [{ eventId: EVENT_ID }]);
  assert.equal(test_.calls.real.length, 0);
});
