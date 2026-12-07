import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(import.meta.url);
const cases = JSON.parse(readFileSync(path.join(root, 'contracts/golden/door-reject-test-tickets/truth-table.json'), 'utf8'));
const message = 'Test ticket — not valid for entry';
const stamp = { seconds: 1, nanoseconds: 0 };
// Keep #69's provenance and single-use regressions on a valid, deterministic show day.
const today = '2027-09-24';
const now = `${today}T10:00:00.000Z`;
const showWindow = { startDate: new Date(`${today}T07:00:00.000Z`), endDate: new Date(`${today}T15:00:00.000Z`) };

// Transpile real source in memory. Only named dependencies can load: no SDK, secrets,
// process, network, dynamic imports, or application initialisation enter this sandbox.
function loader({ testMode = true, hostEnv = null, db, session = { ok: true, decodedToken: { uid: 'staff' } }, events = [], audits = [] } = {}) {
  const cache = new Map();
  const stubs = {
    'firebase-admin/firestore': { getFirestore: () => db, FieldValue: { serverTimestamp: () => ({ sentinel: 'serverTimestamp' }) }, Timestamp: { now: () => stamp, fromDate: (date) => ({ seconds: Math.floor(date.getTime() / 1000), nanoseconds: 0, toDate: () => new Date(date) }) } },
    // Mock schedule dependencies; the real context and day policy still execute.
    '@/sanity/lib/client': { client: { fetch: async () => [] } },
    '@/sanity/queries': { ticketTypeScheduleTraitsQuery: 'fixture schedule traits' },
    '@/lib/show-window-lookup': {
      resolveShowWindowLookupStrict: async () => () => showWindow,
      // The capability gate now resolves the window for every admin; the same fixed window.
      resolveShowWindowLookup: async () => () => showWindow,
      computeShowDays: (window) => {
        assert.equal(window, showWindow);
        return [today];
      },
    },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    // live-beta-split F4: the door takes the request environment; the real route reads it from the
    // host. A live door is env 'live', a test door env 'beta'. lib/deploy-env.ts itself is real.
    '@/lib/request-deploy-env': { requestHostContext: async () => ({ env: hostEnv ?? (testMode ? 'beta' : 'live') }), hostContextOfHeaders: () => ({ env: hostEnv ?? (testMode ? 'beta' : 'live') }) },
    '@/lib/admin-auth': { getAdminSession: async () => session, isAdminToken: () => true, hasCapability: () => true },
    '@/lib/checkin-unauth-audit': { auditNotAuthorizedAttempt: async ({ error }) => { audits.push({ outcome: 'not-authorized', refusalReason: error }); return true; } },
    'node:crypto': require('node:crypto'),
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({ addCheckinAttempt: async (record) => { audits.push(record); return { id: 'audit' }; } }) },
    '@/lib/qr': { generateBookingRefQrDataUri: () => { throw Error('QR generation outside test scope'); } },
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'react/jsx-runtime': require('react/jsx-runtime'),
    // The route's door-test and event-id collaborators read next/headers and Firestore: stubbed at the
    // boundary with the testing switch OFF, and any test-reference scan that reaches them fails loudly.
    '@/lib/checkin-testing/request': { checkinTestingOnForCapability: async () => false, deployEnvForHeaders: () => hostEnv ?? (testMode ? 'beta' : 'live') },
    '@/lib/checkin-testing/test-audit': { recordDoorTestAttempt: async () => { throw Error('door-test audit is outside this harness'); } },
    '@/lib/checkin-testing/test-checkin': { checkInTestTicket: async () => { throw Error('door-test path is outside this harness'); } },
    '@/lib/door-offline/attempt-store': { createAttemptWithId: async () => 'created' },
  };
  const allowed = new Set(['lib/checkin.ts', 'lib/checkin-day-policy.ts', 'lib/checkin-context.ts', 'lib/checkin-test-ticket-guard.ts', 'lib/checkin-audit.ts', 'lib/tickets-constants.ts', 'lib/deploy-env.ts', 'lib/registration.ts', 'lib/checkout-reservation.ts', 'lib/orders.ts', 'lib/payments/pending-hold.ts', 'app/api/admin/checkin/route.ts', 'components/admin/DoorResultBanner.tsx', 'components/admin/doorStrings.ts', 'lib/admin-capability-gate.ts', 'lib/phone.ts', 'lib/countries.ts', 'lib/country-dial-codes.ts', 'lib/booking-ref.ts', 'lib/admin-request-guard.ts', 'lib/site-hosts.ts', 'lib/admin-json-body.ts', 'lib/show-days.ts', 'lib/show-day-format.ts', 'lib/booking-ref-normalize.ts', 'lib/checkin-testing/env.ts', 'lib/fixture-route-guard.ts', 'lib/door-offline/admit-write.ts', 'lib/door-offline/offline-audit.ts']);
  function load(relative) {
    assert.ok(allowed.has(relative), `Unapproved module: ${relative}`);
    if (cache.has(relative)) return cache.get(relative).exports;
    const loadedModule = { exports: {} };
    cache.set(relative, loadedModule);
    const source = readFileSync(path.join(root, relative), 'utf8');
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const resolve = (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      let target = name.startsWith('@/') ? name.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!/\.tsx?$/.test(target)) target += '.ts';
      return load(target);
    };
    vm.runInNewContext(code, { module: loadedModule, exports: loadedModule.exports, require: resolve, console, Date, process: { env: { K_SERVICE: 'hosted-harness' } } }, { filename: relative, timeout: 5000 });
    if (relative === 'lib/checkin-test-ticket-guard.ts') {
      const decide = loadedModule.exports.decideTestTicketAdmission;
      loadedModule.exports.decideTestTicketAdmission = (input) => { events.push({ kind: 'guard', input }); return decide(input); };
    }
    if (relative === 'lib/checkin.ts') {
      const checkIn = loadedModule.exports.checkInByBookingRef;
      loadedModule.exports.checkInByBookingRef = (ref, env) => checkIn(ref, env, { now: () => new Date(now) });
    }
    return loadedModule.exports;
  }
  return load;
}

function noUndefined(value) {
  assert.notEqual(value, undefined);
  if (value && typeof value === 'object') for (const item of Object.values(value)) noUndefined(item);
}
function hasMarker(doc, expected) {
  assert.ok(Object.hasOwn(doc, 'issuedInTestMode'));
  assert.equal(typeof doc.issuedInTestMode, 'boolean');
  assert.equal(doc.issuedInTestMode, expected);
  noUndefined(doc);
}

test('truth table: real pure guard consumes every golden case', () => {
  const decide = loader()('lib/checkin-test-ticket-guard.ts').decideTestTicketAdmission;
  assert.equal(typeof decide, 'function');
  assert.equal(cases.length, 18);
  for (const row of cases) assert.equal(decide(row.input), row.expected, row.id);
  for (const liveMode of [true, false]) {
    assert.equal(decide({ liveMode, issuedInTestMode: undefined }), liveMode ? 'reject_test_ticket' : 'allow');
  }
});

test('builders: the supplied stamp, derived from the payment mode, lands verbatim on order and every ticket', async () => {
  for (const mode of ['live', 'sandbox']) {
    const writes = [];
    const db = { collection: (name) => ({ doc: (id = 'new-order') => ({ id, name }) }), runTransaction: async (fn) => fn({ set: (ref, doc) => writes.push({ ref, doc }) }) };
    const load = loader({ db });
    const testMode = load('lib/deploy-env.ts').issuedInTestModeFor(mode);
    assert.strictEqual(testMode, mode === 'sandbox');
    const builders = load('lib/checkout-reservation.ts');
    const input = { orderId: 'order', bookingRef: 'ref', reference: 'ref', showId: 'show', attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', buyerName: 'Buyer', buyerEmail: 'buyer@example.invalid', ticketType: 'day-visitor', amount: 100, idempotencyKey: 'key', expiresAt: stamp, recoveryToken: 'fixture', recoveryTokenExpiresAt: stamp, now: stamp, gateway: 'ozow', expectedGatewayAmount: null, orderStatus: 'paid', positionStatus: 'paid', purchasedAt: stamp, gatewayPaymentId: null, m_payment_id: 'ref', pf_payment_id: null, issuedInTestMode: testMode };
    const single = builders.buildReservationDocs(input);
    hasMarker(single.order, testMode);
    hasMarker(single.position, testMode);
    const multi = builders.buildMultiReservationDocs({ ...input, lineItems: [0, 1, 2].map((i) => ({ ticketType: 'day-visitor', attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', amount: 100, bookingRef: `ref-${i}`, chosenDay: null })) });
    hasMarker(multi.order, testMode);
    assert.equal(multi.positions.length, 3);
    multi.positions.forEach((doc) => hasMarker(doc, testMode));
    const created = [];
    builders.writeMultiReservationPair({ create: (ref, doc) => created.push(doc) }, { orderRef: { id: 'order' }, positionRefs: [0, 1, 2].map((id) => ({ id: String(id) })) }, multi);
    assert.equal(created.length, 4);
    created.forEach((doc) => hasMarker(doc, testMode));
    await load('lib/orders.ts').createOrderWithPosition(input, { db });
    assert.equal(writes.length, 2);
    assert.equal(writes.filter(({ ref }) => ref.name === 'orders').length, 1);
    assert.equal(writes.filter(({ ref }) => ref.name === 'tickets').length, 1);
    writes.forEach(({ doc }) => hasMarker(doc, testMode));
  }
});

async function scan(row, { status = 'paid', auth = true, found = true, wrongShow = false } = {}) {
  const events = [], audits = [], writes = [];
  let data;
  const query = { where: () => query, limit: () => query };
  const db = {
    collection: () => { assert.ok(auth, 'unauthorised Firestore access'); return query; },
    runTransaction: async (fn) => fn({
      get: async () => { events.push({ kind: 'read' }); return { empty: !found, docs: found ? [{ id: 'ticket', ref: { id: 'ticket' }, data: () => data }] : [] }; },
      update: (ref, patch) => {
        assert.ok(events.some((event) => event.kind === 'guard'), 'guard must run before checked-in write');
        events.push({ kind: 'write' }); writes.push(patch);
      },
    }),
  };
  const load = loader({ testMode: !row.input.liveMode, db, events, audits, session: auth ? { ok: true, decodedToken: { uid: 'staff' } } : { ok: false, reason: 'no-session' } });
  data = { bookingRef: 'ref', showId: wrongShow ? 'other' : load('lib/tickets-constants.ts').NATIONAL_SHOW_ID, attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', ticketType: 'day-visitor', chosenDay: today, status, amount: 100, purchasedAt: stamp, checkedInAt: status === 'checked-in' ? stamp : null, orderId: 'order', m_payment_id: 'ref', pf_payment_id: null };
  if (Object.hasOwn(row.input, 'issuedInTestMode')) data.issuedInTestMode = row.input.issuedInTestMode;
  const before = JSON.stringify(data);
  const response = await load('app/api/admin/checkin/route.ts').POST(new Request('http://fixture.invalid/api/admin/checkin', { method: 'POST', body: JSON.stringify({ bookingRef: 'ref', issuedInTestMode: false, liveMode: false }) }));
  assert.equal(JSON.stringify(data), before, 'source document must not be mutated');
  return { response, body: await response.json(), events, writes, audits, load };
}

test('route: real POST invokes real guard before admission writes and renders refusal', async () => {
  const { renderToStaticMarkup } = require('react-dom/server');
  const { createElement } = require('react');
  for (const row of cases) {
    const result = await scan(row);
    // Split spec.md:208-209: a beta door treats a LIVE ticket (stamp exactly false) as not found,
    // before the guard runs, so the table's 'allow' for that cell is now a not-found refusal with
    // no guard call and no write. A LIVE door still admits a live-stamped ticket (row live-false).
    if (row.input.liveMode === false && row.input.issuedInTestMode === false) {
      assert.equal(result.response.status, 404, row.id);
      assert.equal(result.body.success, false, row.id);
      assert.equal(result.body.error, 'Ticket not found', row.id);
      assert.equal(result.writes.length, 0, row.id);
      assert.ok(!result.events.some((event) => event.kind === 'guard'), `${row.id}: refused before the guard`);
      assert.equal(result.audits.length, 1, row.id);
      continue;
    }
    const reject = row.expected === 'reject_test_ticket';
    assert.equal(result.response.status, reject ? 403 : 200, row.id);
    assert.equal(result.body.success, !reject, row.id);
    assert.equal(result.writes.length, reject ? 0 : 1, row.id);
    const guarded = result.events.find((event) => event.kind === 'guard');
    assert.ok(guarded, row.id);
    assert.equal(guarded.input.liveMode, row.input.liveMode);
    assert.deepEqual(guarded.input.issuedInTestMode, row.input.issuedInTestMode);
    assert.equal(result.audits.length, 1);
    assert.equal(result.audits[0].outcome, reject ? 'test_ticket' : 'admit');
    if (reject) {
      assert.equal(result.body.code, 'test_ticket');
      assert.equal(result.body.error, message);
      const html = renderToStaticMarkup(createElement(result.load('components/admin/DoorResultBanner.tsx').DoorResultBanner, { result: result.body }));
      assert.ok(html.includes(message));
      assert.ok(html.includes('role="alert"'));
      assert.ok(html.includes('bg-error'));
      assert.ok(html.includes('Not checked in'));
    } else {
      assert.equal(result.writes[0].status, 'checked-in');
      assert.ok(result.writes[0].checkedInAt);
    }
  }
});

test('regressions: existing refusals and auth remain effective in both modes', async () => {
  for (const liveMode of [false, true]) {
    // Each door scans its own environment's ticket (a beta door a test-stamped one, a live door a
    // live-stamped one), so the refusal order pinned here is unchanged. The cross-environment
    // edge (beta door, live ticket = not found, spec.md:208-209) is pinned in the route test above.
    const row = { input: { liveMode, issuedInTestMode: !liveMode }, expected: 'allow' };
    for (const [options, status, error] of [
      [{ status: 'reserved' }, 403, 'This ticket has not been paid for.'],
      [{ status: 'checked-in' }, 409, 'Already checked in'],
      [{ wrongShow: true }, 403, 'This ticket is not for this show.'],
      [{ found: false }, 404, 'Ticket not found'],
      [{ auth: false }, 401, 'Unauthorized'],
    ]) {
      const result = await scan(row, options);
      assert.equal(result.response.status, status);
      assert.equal(result.body.error, error);
      assert.equal(result.writes.length, 0);
      assert.equal(result.audits.length, 1);
    }
  }
});

test('unknown door environment: the check-in route refuses with 503 and nothing is read or written', async () => {
  const touched = [];
  const audits = [];
  const db = {
    collection: () => { touched.push('collection'); return { where: () => ({ limit: () => ({ get: async () => { touched.push('read'); return { empty: true, docs: [] }; } }) }) }; },
    runTransaction: async () => { touched.push('transaction'); throw Error('no transaction may start'); },
  };
  for (const testMode of [true, false]) {
    const load = loader({ testMode, hostEnv: 'unknown', db, audits });
    const response = await load('app/api/admin/checkin/route.ts').POST(new Request('http://fixture.invalid/api/admin/checkin', { method: 'POST', body: JSON.stringify({ bookingRef: 'ref' }) }));
    assert.equal(response.status, 503, `testMode ${testMode}`);
    assert.deepEqual(touched, [], 'no collection, read or transaction');
    assert.equal(audits.length, 0);
  }
});
