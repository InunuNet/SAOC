import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';

// F4 (mission nos-security-tiered-access): legacy untagged documents and gateway-coupled stamping.
// DOOR_TEST_ROOT lets contracts/checks/door-reject-test-tickets/mutation.mjs run this file against
// a mutated copy of the source; unset, the real repository is tested.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.DOOR_TEST_ROOT ? path.resolve(process.env.DOOR_TEST_ROOT) : path.resolve(here, '../../..');
const golden = JSON.parse(readFileSync(path.resolve(here, '../../golden/door-reject-test-tickets/legacy-untagged.json'), 'utf8'));
const stamp = { seconds: 1, nanoseconds: 0 };
const today = '2027-09-24';
const now = new Date(`${today}T10:00:00.000Z`);
const showWindow = { startDate: new Date(`${today}T07:00:00.000Z`), endDate: new Date(`${today}T15:00:00.000Z`) };

// Loads real source through an explicit allowlist. live-beta-split F4 replaced the old
// sandbox-constant and admin-toggle stamping (lib/ticket-issuance-mode.ts, lib/payments/sandbox-mode.ts,
// lib/ticketing-test-mode.ts, all deleted): the stamp is now `issuedInTestModeFor(paymentMode)` from
// the REAL lib/deploy-env.ts, passed to the builders by the caller, and the door takes the request
// environment. Nothing here is stubbed except the SDK edge, so a mutated deploy-env copy is felt.
function loader({ db } = {}) {
  const cache = new Map();
  const stubs = {
    'firebase-admin/firestore': { getFirestore: () => db, FieldValue: { serverTimestamp: () => ({ sentinel: 'serverTimestamp' }) }, Timestamp: { now: () => stamp, fromDate: (date) => ({ seconds: Math.floor(date.getTime() / 1000), nanoseconds: 0 }) } },
    'node:crypto': crypto,
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    '@/lib/checkin-context': { getCheckinContext: async () => ({ window: showWindow, daySelectionTypes: ['day-visitor', 'early-bird'], excludedDaysByType: {} }) },
    '@/lib/show-window-lookup': { computeShowDays: () => [today] },
    '@/lib/qr': { generateBookingRefQrDataUri: () => { throw Error('QR outside test scope'); } },
  };
  const allowed = new Set(['lib/checkin.ts', 'lib/checkin-day-policy.ts', 'lib/checkin-test-ticket-guard.ts', 'lib/tickets-constants.ts', 'lib/deploy-env.ts', 'lib/registration.ts', 'lib/checkout-reservation.ts', 'lib/orders.ts', 'lib/payments/pending-hold.ts', 'lib/phone.ts', 'lib/countries.ts', 'lib/country-dial-codes.ts', 'lib/booking-ref.ts', 'lib/booking-ref-normalize.ts', 'lib/show-days.ts', 'lib/door-offline/admit-write.ts', 'lib/checkin-audit.ts', 'lib/door-offline/offline-audit.ts', 'lib/ticket-issuance-mode.ts']);
  function load(relative) {
    assert.ok(allowed.has(relative), `Unapproved module: ${relative}`);
    if (cache.has(relative)) return cache.get(relative).exports;
    const mod = { exports: {} };
    cache.set(relative, mod);
    const source = readFileSync(path.join(root, relative), 'utf8');
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const resolve = (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      let target = name.startsWith('@/') ? name.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!/\.tsx?$/.test(target)) target += '.ts';
      return load(target);
    };
    vm.runInNewContext(code, { module: mod, exports: mod.exports, require: resolve, console, Date }, { filename: relative, timeout: 5000 });
    return mod.exports;
  }
  return load;
}

const builderInput = { orderId: 'order', bookingRef: 'ref', reference: 'ref', showId: 'show', attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', buyerName: 'Buyer', buyerEmail: 'buyer@example.invalid', ticketType: 'day-visitor', amount: 100, idempotencyKey: 'key', expiresAt: stamp, recoveryToken: 'fixture', recoveryTokenExpiresAt: stamp, now: stamp, gateway: 'ozow', expectedGatewayAmount: null, orderStatus: 'paid', positionStatus: 'paid', purchasedAt: stamp, gatewayPaymentId: null, m_payment_id: 'ref', pf_payment_id: null };

// The doors a request environment maps to: a live door is `live`, a beta door is `beta`.
const DOOR_ENV = { liveDoor: 'live', testDoor: 'beta' };

// Every creation path, stamped as the checkout route stamps it: issuedInTestModeFor(paymentMode).
async function issue({ paymentMode }) {
  const writes = [];
  const db = { collection: (name) => ({ doc: (id = 'new-order') => ({ id, name }) }), runTransaction: async (fn) => fn({ set: (ref, doc) => writes.push(doc) }) };
  const load = loader({ db });
  const issuedInTestMode = load('lib/deploy-env.ts').issuedInTestModeFor(paymentMode);
  const checkoutInput = { ...builderInput, issuedInTestMode };
  const builders = load('lib/checkout-reservation.ts');
  const single = builders.buildReservationDocs(checkoutInput);
  const multi = builders.buildMultiReservationDocs({ ...checkoutInput, lineItems: [0, 1].map((i) => ({ ticketType: 'day-visitor', attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', amount: 100, bookingRef: `ref-${i}`, chosenDay: null })) });
  await load('lib/orders.ts').createOrderWithPosition(checkoutInput, { db });
  return [single.order, single.position, multi.order, ...multi.positions, ...writes];
}

test('stamp matrix: every creation path stamps true unless the payment mode is live', async () => {
  for (const row of golden.stampMatrix) {
    const docs = await issue({ paymentMode: row.paymentMode });
    assert.equal(docs.length, 7, row.id);
    docs.forEach((doc, index) => {
      assert.ok(Object.hasOwn(doc, 'issuedInTestMode'), row.id);
      assert.strictEqual(doc.issuedInTestMode, row.expectedStamp, `${row.id} doc ${index}`);
    });
  }
});

test('stamp source: live is literal false, sandbox is literal true, and only sandbox may override the amount', () => {
  const env = loader({})('lib/deploy-env.ts');
  assert.strictEqual(env.issuedInTestModeFor('live'), false);
  assert.strictEqual(env.issuedInTestModeFor('sandbox'), true);
  assert.strictEqual(env.sandboxAmountOverrideAllowed('live'), false);
  assert.strictEqual(env.sandboxAmountOverrideAllowed('sandbox'), true);
});

async function scan(ticket, { doorEnv }) {
  const writes = [];
  let data;
  const query = { where: () => query, limit: () => query };
  const db = {
    collection: () => query,
    runTransaction: async (fn) => fn({
      get: async () => ({ empty: false, docs: [{ id: 'ticket', ref: { id: 'ticket' }, data: () => data }] }),
      update: (ref, patch) => writes.push(patch),
    }),
  };
  const load = loader({ db });
  data = { bookingRef: 'ref', showId: load('lib/tickets-constants.ts').NATIONAL_SHOW_ID, attendeeName: 'Guest', attendeeEmail: 'guest@example.invalid', ticketType: 'day-visitor', chosenDay: today, amount: 100, purchasedAt: stamp, checkedInAt: null, orderId: 'order', m_payment_id: 'ref', pf_payment_id: null, ...ticket };
  const before = JSON.stringify(data);
  const result = await load('lib/checkin.ts').checkInByBookingRef('ref', doorEnv, { now: () => now });
  assert.equal(JSON.stringify(data), before, 'source document must not be mutated');
  return { result, writes };
}

const outcome = (result) => (result.ok ? 'admit' : result.code);

test('legacy rows: untagged and ambiguous documents are refused at a live door and unchanged at a beta door', async () => {
  for (const row of golden.rows) {
    const ticket = { ...row.ticket };
    if (ticket.checkedInAt === 'stamp') ticket.checkedInAt = stamp;
    for (const [door, expected] of [['liveDoor', row.liveDoor], ['testDoor', row.testDoor]]) {
      const { result, writes } = await scan(ticket, { doorEnv: DOOR_ENV[door] });
      assert.equal(outcome(result), expected, `${row.id} ${door}`);
      assert.equal(writes.length, expected === 'admit' ? 1 : 0, `${row.id} writes`);
    }
  }
});

test('unknown door environment: nothing is admitted and nothing is written, for every row', async () => {
  for (const row of golden.rows) {
    const ticket = { ...row.ticket };
    if (ticket.checkedInAt === 'stamp') ticket.checkedInAt = stamp;
    const { result, writes } = await scan(ticket, { doorEnv: 'unknown' });
    assert.equal(outcome(result), 'wrong-show', row.id);
    assert.equal(writes.length, 0, row.id);
  }
});

test('real order guarantee: documents issued in live mode carry literal false and are admitted at a live door', async () => {
  const live = await issue({ paymentMode: 'live' });
  for (const doc of live) assert.strictEqual(doc.issuedInTestMode, false);
  const admitted = await scan({ status: 'paid', issuedInTestMode: live[1].issuedInTestMode }, { doorEnv: 'live' });
  assert.equal(outcome(admitted.result), 'admit');
  const sandboxIssued = await issue({ paymentMode: 'sandbox' });
  const refused = await scan({ status: 'paid', issuedInTestMode: sandboxIssued[1].issuedInTestMode }, { doorEnv: 'live' });
  assert.equal(outcome(refused.result), 'test_ticket');
});

test('settlement: marking an order paid never rewrites the issued test marker, and a wrong-mode notice marks nothing', async () => {
  for (const marker of [true, false]) {
    for (const [mode, shouldCommit] of [[marker ? 'sandbox' : 'live', true], [marker ? 'live' : 'sandbox', false]]) {
      const patches = [];
      const docs = {
        order: { m_payment_id: 'ref', gateway: 'ozow', status: 'reserved', issuedInTestMode: marker, buyerEmail: 'b@example.invalid', buyerName: 'Buyer' },
        t1: { bookingRef: 'ref-1', attendeeName: 'Guest', ticketType: 'day-visitor', issuedInTestMode: marker },
      };
      const db = {
        collection: (name) => ({
          doc: (id) => ({ id }),
          where: () => ({ get: async () => ({ empty: false, docs: name === 'tickets' ? [{ id: 't1' }] : [{ id: 'order' }] }) }),
        }),
        runTransaction: async (fn) => fn({
          get: async (ref) => ({ exists: true, data: () => docs[ref.id] }),
          update: (ref, patch) => patches.push({ id: ref.id, patch }),
        }),
      };
      const result = await loader({ db })('lib/orders.ts').markOrderAndPositionPaidByPaymentId(
        { m_payment_id: 'ref', gatewayPaymentId: 'gw', now: stamp, orderId: 'order', expectedGateway: 'ozow', mode }, { db });
      assert.equal(result.committed, shouldCommit, `marker ${marker} mode ${mode}`);
      assert.equal(patches.length, shouldCommit ? 2 : 0, 'order and position are both updated, or neither');
      for (const { id, patch } of patches) {
        assert.equal(Object.hasOwn(patch, 'issuedInTestMode'), false, `${id} patch must not carry the marker`);
      }
    }
  }
});
