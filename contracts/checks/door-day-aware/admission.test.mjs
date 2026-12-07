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
const cases = JSON.parse(readFileSync(path.join(root, 'contracts/golden/door-day-aware/truth-table.json'), 'utf8'));
const provenanceCases = JSON.parse(readFileSync(path.join(root, 'contracts/golden/door-reject-test-tickets/truth-table.json'), 'utf8'));
const windowFields = { startDate: '2027-09-23T07:00:00Z', endDate: '2027-09-26T13:00:00Z' };
// F1: the door derives valid days from the type's Sanity excludedDays. This truth table predates
// F1 and pins weekend-pass as admitted once on EVERY show day, which in data terms is a configured
// type excluding nothing ([]). Every other type is unset (once, on any show day), as before.
const excludedDaysByType = { 'weekend-pass': [], 'weekend-pass-early-bird': [] };
const excludedFor = (ticketType) => (Object.hasOwn(excludedDaysByType, ticketType) ? excludedDaysByType[ticketType] : undefined);
const context = { window: { startDate: new Date(windowFields.startDate), endDate: new Date(windowFields.endDate) }, daySelectionTypes: ['day-visitor', 'early-bird', 'future-day-product'], excludedDaysByType };
const nowDefault = '2027-09-24T10:00:00Z';
function timestamp(value) { return { seconds: Math.floor(new Date(value).getTime() / 1000), nanoseconds: 0, toDate: () => new Date(value) }; }
const stamp = { seconds: 1, nanoseconds: 0 };
// FieldValue.serverTimestamp() sentinel: lib/checkin.ts writes doorUpdatedAt with it on admit (door plan F4).
const SERVER_TIMESTAMP = Object.freeze({ sentinel: 'serverTimestamp' });

// Transpile real source in memory. Only named dependencies can load: no SDK, secrets,
// process, network, dynamic imports, or application initialisation enter this sandbox.
function loader({ testMode = true, db, session = { ok: true, decodedToken: { uid: 'staff' } }, events = [], audits = [], now = nowDefault, contextValue = context, auditFails = false } = {}) {
  const cache = new Map();
  const stubs = {
    'firebase-admin/firestore': { getFirestore: () => db, FieldValue: { serverTimestamp: () => SERVER_TIMESTAMP }, Timestamp: { now: () => timestamp(now), fromDate: (date) => timestamp(date) } },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    // The request's environment, from the strict host resolver; these rows run as the live site.
    '@/lib/request-deploy-env': { hostContextOfHeaders: () => ({ env: testMode ? 'beta' : 'live' }) },
    '@/lib/admin-auth': { getAdminSession: async () => session, isAdminToken: () => true, hasCapability: () => true },
    '@/lib/checkin-audit-store': { createFirestoreCheckinAttemptsStore: () => ({ addCheckinAttempt: async (record) => { audits.push(record); if (auditFails) throw Error('audit unavailable'); return { id: 'audit' }; } }) },
    '@/lib/qr': { generateBookingRefQrDataUri: () => { throw Error('QR generation outside test scope'); } },
    'node:crypto': require('node:crypto'),
    '@/lib/checkin-unauth-audit': { auditNotAuthorizedAttempt: async ({ error }) => { audits.push({ outcome: 'not-authorized', refusalReason: error }); return true; } },
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/checkin-context': { getCheckinContext: async () => { if (contextValue instanceof Error) throw contextValue; return contextValue; } },
    '../sanity/lib/client': { client: null },
    '../sanity/queries': {},
    'react/jsx-runtime': require('react/jsx-runtime'),
    // The capability gate (allowed above) and the check-in route import these door-test and testing-switch
    // modules. They read Firestore and next/headers, so they are stubbed, never loaded. The door-test
    // path is covered by lib/checkin-testing/test-checkin.test.ts; here any test-reference scan fails loudly.
    '@/lib/checkin-testing/request': { checkinTestingOnForCapability: async () => false, deployEnvForHeaders: () => (testMode ? 'beta' : 'live') },
    '@/lib/checkin-testing/test-audit': { recordDoorTestAttempt: async () => { throw Error('door-test audit is outside this harness'); } },
    '@/lib/checkin-testing/test-checkin': { checkInTestTicket: async () => { throw Error('door-test path is outside this harness'); } },
    '@/lib/door-offline/attempt-store': { createAttemptWithId: async () => 'created' },
  };
  // lib/admin-capability-gate.ts: imported by the route since #227; its two collaborators are the
  // admin-auth stub above. lib/show-days.ts and lib/booking-ref-normalize.ts: pure modules the day policy and
  // booking-ref moved onto in the door plan (F4). lib/door-offline/admit-write.ts: the one shared admission write
  // shape (F5), imported by lib/checkin.ts; offline-audit.ts: pure id validators the route uses. None reads a
  // network or Firestore beyond the stubbed SDK. lib/phone.ts and its two data tables: imported by lib/registration.ts since
  // #280; pure, no I/O. Neither can reach the door decision or any network, which is what this list guards.
  const allowed = new Set(['lib/admin-capability-gate.ts', 'lib/phone.ts', 'lib/countries.ts', 'lib/country-dial-codes.ts', 'lib/booking-ref.ts', 'lib/admin-request-guard.ts', 'lib/site-hosts.ts', 'lib/admin-json-body.ts', 'lib/checkin.ts', 'lib/checkin-day-policy.ts', 'lib/show-days.ts', 'lib/show-day-format.ts', 'lib/booking-ref-normalize.ts', 'lib/checkin-testing/env.ts', 'lib/deploy-env.ts', 'lib/fixture-route-guard.ts', 'lib/door-offline/admit-write.ts', 'lib/door-offline/offline-audit.ts', 'lib/show-window-lookup.ts', 'lib/show-resolution.ts', 'lib/checkin-test-ticket-guard.ts', 'lib/checkin-audit.ts', 'lib/tickets-constants.ts', 'lib/registration.ts', 'lib/checkout-reservation.ts', 'lib/orders.ts', 'lib/payments/pending-hold.ts', 'app/api/admin/checkin/route.ts', 'components/admin/DoorResultBanner.tsx', 'components/admin/doorStrings.ts']);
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
    vm.runInNewContext(code, { module: loadedModule, exports: loadedModule.exports, require: resolve, process: { env: { K_SERVICE: 'hosted-harness' } }, console: { ...console, error: () => {} }, Date: relative === 'app/api/admin/checkin/route.ts' || relative === 'lib/admin-capability-gate.ts' ? Date : class extends Date { constructor(...args) { if (!args.length) throw Error('Inject the clock'); super(...args); } static now() { throw Error('Inject the clock'); } static [Symbol.hasInstance](value) { return value instanceof Date; } } }, { filename: relative, timeout: 5000 });
    if (relative === 'lib/checkin-test-ticket-guard.ts') {
      const decide = loadedModule.exports.decideTestTicketAdmission;
      loadedModule.exports.decideTestTicketAdmission = (input) => { events.push({ kind: 'guard', input }); return decide(input); };
    }
    if (relative === 'lib/checkin.ts') {
      const real = loadedModule.exports.checkInByBookingRef;
      loadedModule.exports.checkInByBookingRef = (ref, env) => real(ref, env, { now: () => { events.push({ kind: 'clock' }); return new Date(now); }, getContext: async () => { events.push({ kind: 'context' }); if (contextValue instanceof Error) throw contextValue; return contextValue; } });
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

function pureInput(row) {
  const input = structuredClone(row.input);
  input.excludedDays = excludedFor(input.ticket.ticketType);
  input.now = new Date(input.now);
  if (input.window) input.window = { startDate: new Date(input.window.startDate), endDate: new Date(input.window.endDate) };
  if (input.ticket.checkedInAt) input.ticket.checkedInAt = new Date(input.ticket.checkedInAt);
  return input;
}

test('truth table: real pure policy, clock injection and no mutation', () => {
  const decide = loader()('lib/checkin-day-policy.ts').decideDayAdmission;
  assert.equal(typeof decide, 'function');
  assert.ok(cases.length >= 231);
  for (const row of cases) {
    const input = pureInput(row);
    const before = JSON.stringify(input);
    assert.deepEqual(JSON.parse(JSON.stringify(decide(input))), row.expected, row.id);
    assert.equal(JSON.stringify(input), before, row.id);
  }
});

async function scan({ ticket = {}, now = nowDefault, liveMode = false, auth = true, reason = 'no-session', found = true, wrongShow = false, bookingRef = 'ref', malformed = false, contextValue = context, retry = false, retryWinner = false, auditFails = false, dbFails = false } = {}) {
  const events = [], audits = [], writes = [];
  const data = { bookingRef: 'ref', showId: 'national-show', attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', ticketType: 'vip', status: 'paid', amount: 100, purchasedAt: stamp, checkedInAt: null, orderId: 'order', issuedInTestMode: liveMode ? false : true, ...ticket };
  if (typeof data.checkedInAt === 'string') data.checkedInAt = timestamp(data.checkedInAt);
  // Production stores Timestamps in the day map too, so the route's instant comparison sees real ones.
  if (data.checkIns && typeof data.checkIns === 'object') data.checkIns = Object.fromEntries(Object.entries(data.checkIns).map(([day, value]) => [day, typeof value === 'string' ? timestamp(value) : value]));
  const query = { where: () => query, limit: () => query };
  const db = {
    collection: () => { assert.ok(auth, 'auth must precede ticket access'); return query; },
    runTransaction: async (fn) => {
      if (dbFails) throw Error('database unavailable');
      let pending = [];
      let snapshotData = data;
      const tx = {
        get: async () => { events.push('read'); return { empty: !found, docs: found ? [{ id: 'ticket', ref: { id: 'ticket' }, data: () => snapshotData }] : [] }; },
        update: (ref, patch) => { assert.ok(events.some((e) => e.kind === 'guard')); noUndefined(patch); pending.push(patch); },
      };
      let result = await fn(tx);
      if (retry || retryWinner) {
        if (retryWinner) snapshotData = { ...data, ...pending[0] };
        pending = []; result = await fn(tx);
      }
      writes.push(...pending);
      return result;
    },
  };
  const load = loader({ db, events, audits, now, contextValue, testMode: !liveMode, auditFails, session: auth ? { ok: true, decodedToken: { uid: 'staff' } } : { ok: false, reason } });
  data.showId = wrongShow ? 'other' : load('lib/tickets-constants.ts').NATIONAL_SHOW_ID;
  const before = JSON.stringify(data);
  const response = await load('app/api/admin/checkin/route.ts').POST(new Request('http://fixture.invalid/api/admin/checkin', { method: 'POST', body: malformed ? '{' : JSON.stringify({ bookingRef, now: '2099-01-01', chosenDay: '2099-01-01', requiresDaySelection: false, checkIns: {}, issuedInTestMode: false, liveMode: false }) }));
  assert.equal(JSON.stringify(data), before, 'read data must not be mutated');
  return { response, body: await response.json(), writes, audits, events, load };
}

function refusal(result, status, code, error, outcome = code) {
  assert.equal(result.response.status, status);
  assert.equal(result.body.success, false);
  assert.equal(result.body.code, code);
  assert.equal(result.body.error, error);
  assert.equal(result.writes.length, 0);
  assert.ok(!result.writes.some((patch) => Object.hasOwn(patch, 'doorUpdatedAt')), 'a refused scan must not write doorUpdatedAt');
  assert.equal(result.audits.length, 1);
  assert.equal(result.audits[0].outcome, outcome);
  assert.equal(result.audits[0].refusalReason, error);
  const { renderToStaticMarkup } = require('react-dom/server');
  const html = renderToStaticMarkup(require('react').createElement(result.load('components/admin/DoorResultBanner.tsx').DoorResultBanner, { result: result.body }));
  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes(error));
  assert.ok(html.includes(code === 'already-checked-in' ? 'Already used' : 'Not checked in'));
}

test('route: entire golden table through real POST and real service', async () => {
  for (const row of cases) {
    const input = pureInput(row);
    const result = await scan({ ticket: row.input.ticket, now: row.input.now, contextValue: { window: input.window, daySelectionTypes: input.requiresDaySelection ? [input.ticket.ticketType] : [], excludedDaysByType } });
    if (!row.expected.ok) {
      refusal(result, row.expected.httpStatus, row.expected.code, row.expected.error);
    } else {
      assert.equal(result.response.status, 200, row.id);
      assert.equal(result.body.success, true, row.id);
      assert.equal(result.body.firstAdmission, row.expected.firstAdmission, row.id);
      assert.equal(result.writes.length, 1, row.id);
      assert.equal(result.audits.length, 1);
      assert.equal(result.audits[0].outcome, 'admit');
      const patch = result.writes[0];
      assert.equal(patch.status, 'checked-in');
      // The delta cursor is written in the SAME update as the admission, from the server clock (spec B1).
      assert.equal(patch.doorUpdatedAt, SERVER_TIMESTAMP, `${row.id}: doorUpdatedAt in the admitting update`);
      // C2 (door plan F5): the success body is trimmed to what the scanner shows plus the server clock.
      assert.deepEqual(Object.keys(result.body).sort(), ['firstAdmission', 'serverNow', 'success', 'ticket'], row.id);
      assert.deepEqual(Object.keys(result.body.ticket).sort(), ['attendeeName', 'bookingRef', 'checkInDays', 'day', 'ticketType'], row.id);
      assert.equal(result.body.ticket.day, row.expected.day, row.id);
      assert.deepEqual(result.body.ticket.checkInDays, Object.keys(patch.checkIns).sort(), row.id);
      const first = row.input.ticket.checkedInAt;
      assert.equal(patch.checkedInAt.seconds, timestamp(first || row.input.now).seconds, row.id);
      if (['weekend-pass', 'weekend-pass-early-bird'].includes(input.ticket.ticketType)) {
        if (first) {
          const firstDay = new Date(new Date(first).getTime() + 7200000).toISOString().slice(0, 10);
          const firstStored = Object.values(input.ticket.checkIns || {}).some((v) => new Date(v).getTime() === new Date(first).getTime());
          if (!firstStored && !Object.hasOwn(input.ticket.checkIns || {}, firstDay)) assert.equal(patch.checkIns[firstDay].seconds, timestamp(first).seconds, row.id);
          else if (!Object.hasOwn(input.ticket.checkIns || {}, firstDay) && firstDay !== row.expected.day) assert.ok(!Object.hasOwn(patch.checkIns, firstDay), `${row.id}: no phantom first-day backfill`);
        }
        assert.equal(patch.checkIns[row.expected.day].seconds, timestamp(row.input.now).seconds, row.id);
        for (const [day, previous] of Object.entries(input.ticket.checkIns || {})) assert.equal(patch.checkIns[day].seconds, timestamp(previous).seconds, row.id);
      }
    }
  }
});

test('regressions: every PR69 provenance row in real route and guard precedence', async () => {
  for (const row of provenanceCases) {
    const reject = row.expected === 'reject_test_ticket';
    const ticket = { ticketType: 'vip', issuedInTestMode: row.input.issuedInTestMode };
    const result = await scan({ ticket, liveMode: row.input.liveMode });
    // Split spec.md:208-209: a beta door treats a LIVE ticket (stamp exactly false) as not found,
    // before any other reason. The golden table predates that rule and says 'allow' for that cell.
    const liveTicketAtBetaDoor = row.input.liveMode === false && row.input.issuedInTestMode === false;
    if (liveTicketAtBetaDoor) refusal(result, 404, 'not-found', 'Ticket not found');
    else if (reject) refusal(result, 403, 'test_ticket', 'Test ticket — not valid for entry');
    else { assert.equal(result.response.status, 200, row.id); assert.equal(result.writes.length, 1); }
    if (reject) {
      for (const contextValue of [{ ...context, window: null }, new Error('context unavailable')]) {
        const blocked = await scan({ ticket: { ...ticket, status: 'checked-in', chosenDay: 'bad' }, liveMode: true, contextValue });
        refusal(blocked, 403, 'test_ticket', 'Test ticket — not valid for entry');
      }
    }
  }
});

test('regressions: auth, validation, lookup, ordering, unpaid and infrastructure', async () => {
  for (const liveMode of [false, true]) {
    for (const [options, status, code, copy, outcome] of [
      [{ auth: false }, 401, 'not-authorized', 'Unauthorized'],
      [{ auth: false, reason: 'invalid-session' }, 401, 'not-authorized', 'Unauthorized'],
      [{ auth: false, reason: 'not-admin' }, 403, 'not-authorized', 'Forbidden'],
      [{ malformed: true }, 400, 'bad-request', 'Invalid request body.', 'malformed'],
      [{ bookingRef: '' }, 400, 'bad-request', 'A booking reference is required.', 'malformed'],
      [{ bookingRef: 42 }, 400, 'bad-request', 'A booking reference is required.', 'malformed'],
      [{ found: false, contextValue: new Error('context unavailable') }, 404, 'not-found', 'Ticket not found'],
      [{ wrongShow: true, ticket: { issuedInTestMode: true } }, 403, 'wrong-show', 'This ticket is not for this show.'],
      [{ ticket: { status: 'reserved' } }, 403, 'unpaid', 'This ticket has not been paid for.'],
      [{ ticket: { status: 'checked-in' } }, 409, 'already-checked-in', 'Already checked in'],
      [{ ticket: { status: 'reserved', ticketType: 'day-visitor', chosenDay: '2027-09-25' }, contextValue: { ...context, window: null } }, 403, 'not_show_day', 'The show is not open today.'],
      [{ ticket: { status: 'reserved', ticketType: 'day-visitor', chosenDay: '2027-09-25' } }, 403, 'wrong_day', 'Valid on Saturday 25 September 2027'],
      [{ dbFails: true }, 500, 'infra-error', 'Check-in failed. Please try again.'],
      [{ contextValue: new Error('catalogue unavailable') }, 500, 'infra-error', 'Check-in failed. Please try again.'],
    ]) {
      const result = await scan({ ...options, liveMode });
      refusal(result, status, code, copy, outcome);
      if (options.auth === false || options.malformed || Object.hasOwn(options, 'bookingRef')) assert.equal(result.events.length, 0);
    }
  }
});

test('route: concurrent winner forces retry refusal with one audit', async () => {
  refusal(await scan({ ticket: { ticketType: 'weekend-pass' }, retryWinner: true }), 409, 'already-checked-in', 'Already checked in');
});

test('route: retry yields one audit; day two preserves first stamp; sequential duplicate refuses', async () => {
  let ticket = { ticketType: 'weekend-pass' };
  const first = await scan({ ticket, retry: true });
  assert.equal(first.response.status, 200);
  assert.equal(first.audits.length, 1);
  assert.equal(first.writes.length, 1);
  assert.equal(first.events.filter((e) => e.kind === 'clock').length, 1);
  assert.equal(first.events.filter((e) => e.kind === 'context').length, 1);
  ticket = { ...ticket, ...first.writes[0] };
  refusal(await scan({ ticket }), 409, 'already-checked-in', 'Already checked in');
  const second = await scan({ ticket, now: '2027-09-25T10:00:00Z' });
  assert.equal(second.response.status, 200);
  assert.equal(second.body.firstAdmission, false);
  assert.equal(second.writes[0].checkedInAt.seconds, first.writes[0].checkedInAt.seconds);
  assert.deepEqual(Object.keys(second.writes[0].checkIns).sort(), ['2027-09-24', '2027-09-25']);
  ticket = { ...ticket, ...second.writes[0] };
  const third = await scan({ ticket, now: '2027-09-26T10:00:00Z' });
  assert.equal(third.response.status, 200);
  assert.equal(third.body.firstAdmission, false);
  refusal(await scan({ ticket: { ...ticket, ...third.writes[0] }, now: '2027-09-26T10:00:00Z' }), 409, 'already-checked-in', 'Already checked in');
  const unavailable = await scan({ ticket: { ticketType: 'day-visitor', chosenDay: '2027-09-25' }, auditFails: true });
  refusal(unavailable, 403, 'wrong_day', 'Valid on Saturday 25 September 2027');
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

// Split spec.md:208-209 ("a beta door treats a live ticket as not found"; spec.md:187-189, the record's
// environment is its stamp). The tables above run each door against that door's OWN tickets (a beta
// door scans a test-stamped ticket, a live door a live-stamped one) so the day policy they pin is
// unchanged; these rows pin the cross-environment edge itself.
test('split: a beta door finds no live-stamped ticket, whatever the day policy would say', async () => {
  for (const ticket of [{}, { ticketType: 'weekend-pass' }, { status: 'checked-in' }, { status: 'reserved' }, { voidedAt: stamp }]) {
    refusal(await scan({ ticket: { ...ticket, issuedInTestMode: false }, liveMode: false }), 404, 'not-found', 'Ticket not found');
  }
});

test('split: a LIVE door still handles a live-stamped ticket exactly as before (admit, then already-checked-in)', async () => {
  const first = await scan({ ticket: { ticketType: 'vip' }, liveMode: true });
  assert.equal(first.response.status, 200);
  assert.equal(first.writes.length, 1);
  refusal(await scan({ ticket: { ticketType: 'vip', status: 'checked-in' }, liveMode: true }), 409, 'already-checked-in', 'Already checked in');
});
