// Regression test (round2 BUG 2): a gateway-confirmed PAID notification for a superseded stand
// payment attempt must not vanish. The order stays pending (no auto-settle), a
// `supersededPaidAttempts` entry (per attempt) is written, and the admin payment notice is sent once. A
// replay writes no second marker and sends no second notice. The normal single-attempt payment
// still settles exactly as before. Real handler, fake provider and fake Firestore; no network.
//   node --test scripts/checks/regressions/stand-payment-superseded-paid.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FILE = 'lib/vendor-stand-payment-notification.ts';
const VSID = 'aB3dEfGh1234567890ZZ';
const CURRENT_ATTEMPT = 'attemptB';
const OLD_ATTEMPT = 'attemptA';
const AMOUNT_RAND = 1450;
const NOW = { tag: 'now' };

const jsonResponse = (body, init) => new Response(JSON.stringify(body), init);
const noop = () => undefined;

function parseAttempt(ref) {
  const i = ref.indexOf('::');
  return i === -1 ? null : ref.slice(i + 2);
}

function loadHandler(sent) {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, FILE), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const stubs = {
    'next/server': { NextResponse: { json: jsonResponse } },
    'firebase-admin/firestore': { getFirestore: noop, Timestamp: { now: () => NOW } },
    '@/lib/firebase-admin': { initAdmin: noop },
    '@/lib/request-guards': { readBodyTextWithinLimit: async () => 'body' },
    '@/lib/vendor-stand-orders': {
      VENDOR_STAND_ORDERS_COLLECTION: 'vendorStandOrders',
      parseVendorSubmissionIdFromStandOrderRef: (ref) =>
        ref.startsWith('VSO-') ? ref.slice(4).split('::')[0] : null,
      parseAttemptIdFromStandOrderRef: parseAttempt,
    },
    '@/lib/vendor-submissions': { VENDOR_SUBMISSIONS_COLLECTION: 'vendorSubmissions' },
    '@/lib/vendor-stand-order-amount': {
      vendorStandOrderAmountMatches: (order, cents) => Math.round(order.amount * 100) === cents,
    },
    '@/lib/confirmation-email': {
      deliverConfirmationEmailAfterCommit: async (send, onError) => {
        try {
          await send();
        } catch (error) {
          onError(error);
        }
      },
    },
    '@/lib/vendor-payment-admin-notice': {
      sendVendorPaymentAdminNoticeEmail: async (input) => {
        if (sent.failAdmin) throw new Error('mail down');
        sent.admin.push(input);
      },
    },
    '@/lib/vendor-payment-confirmation': {
      sendVendorPaymentConfirmationEmail: async (input) => void sent.vendor.push(input),
    },
    '@/lib/site-hosts': { saocUrl: (p) => `https://saoc.test${p}` },
  };
  const loaded = { exports: {} };
  const resolve = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `Unapproved module: ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(
    code,
    {
      module: loaded, exports: loaded.exports, require: resolve, Response, Promise, Object,
      Number, String, Math, Date, Error, setTimeout, clearTimeout,
      console: { error: noop, log: noop, warn: noop },
    },
    { filename: FILE },
  );
  return loaded.exports.POST;
}

function fakeWorld() {
  const docs = {
    vendorStandOrders: {
      [VSID]: { gateway: 'fake', status: 'pending', amount: AMOUNT_RAND, boothSize: 1, attemptId: CURRENT_ATTEMPT },
    },
    vendorSubmissions: {
      [VSID]: { businessName: 'Fynbos Pottery', contactPersonName: 'Jane Vendor', contactEmail: 'j@example.com' },
    },
  };
  const refFor = (collection, id) => ({ collection, id });
  const snapshot = (ref) => {
    const data = docs[ref.collection][ref.id];
    return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
  };
  const apply = (ref, data) => {
    docs[ref.collection][ref.id] = { ...docs[ref.collection][ref.id], ...data };
  };
  const db = {
    collection: (name) => ({ doc: (id) => ({ ...refFor(name, id), get: async () => snapshot(refFor(name, id)) }) }),
    runTransaction: async (fn) =>
      fn({ get: async (ref) => snapshot(ref), update: (ref, data) => apply(ref, data) }),
  };
  return { docs, db, confirmCalls: { n: 0 } };
}

const provider = (reference, { id = 'fake', rawStatus = 'paid', confirmation = { confirmed: true }, calls = { n: 0 } } = {}) => ({
  id,
  verifyNotification: async () => ({
    verified: true,
    notification: {
      reference, rawStatus, grossAmountCents: AMOUNT_RAND * 100, gatewayPaymentId: `gw-${rawStatus}`,
    },
  }),
  mapStatus: (raw) => raw,
  confirmNotification: async () => {
    calls.n += 1;
    return confirmation;
  },
});

async function deliver(world, sent, attemptId, options) {
  const POST = loadHandler(sent);
  const response = await POST(
    provider(`VSO-${VSID}::${attemptId}`, { ...options, calls: world.confirmCalls }),
    { headers: new Headers() },
    { db: world.db },
  );
  return response.status;
}

const freshSent = () => ({ admin: [], vendor: [] });
const hasUndefinedOwn = (obj) => Object.values(obj).some((v) => v === undefined);

test('a confirmed paid notification for a superseded attempt is flagged and noticed', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  assert.equal(await deliver(world, sent, OLD_ATTEMPT), 200);
  const order = world.docs.vendorStandOrders[VSID];
  assert.equal(order.status, 'pending', 'a superseded attempt is never auto-settled');
  const entry = order.supersededPaidAttempts[OLD_ATTEMPT];
  assert.equal(entry.amountCents, AMOUNT_RAND * 100);
  assert.equal(entry.recordedAt, NOW);
  assert.equal(entry.transactionId, 'gw-paid');
  assert.equal(entry.gateway, 'fake');
  assert.notEqual(entry.noticeSentAt, null, 'stamped after the notice went out');
  assert.equal(hasUndefinedOwn(entry), false);
  assert.equal(world.docs.vendorSubmissions[VSID].paymentReceived, undefined);
  assert.equal(sent.admin.length, 1);
  assert.equal(sent.admin[0].businessName, 'Fynbos Pottery');
  assert.equal(sent.vendor.length, 0, 'no vendor receipt: nothing was settled');
});

test('replaying the superseded notification writes no second marker and sends no second notice', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  await deliver(world, sent, OLD_ATTEMPT);
  const marker = world.docs.vendorStandOrders[VSID].supersededPaidAttempts;
  world.confirmCalls.n = 0;
  assert.equal(await deliver(world, sent, OLD_ATTEMPT, { confirmation: { confirmed: false, reason: 'request-failed' } }), 200);
  assert.equal(world.confirmCalls.n, 0, 'a replay must not call the gateway');
  assert.equal(world.docs.vendorStandOrders[VSID].supersededPaidAttempts, marker);
  assert.equal(sent.admin.length, 1);
});

test('an unconfirmed superseded paid notification is still ignored', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  const status = await deliver(world, sent, OLD_ATTEMPT, {
    confirmation: { confirmed: false, reason: 'not-valid' },
  });
  assert.equal(status, 200);
  assert.equal(world.docs.vendorStandOrders[VSID].supersededPaidAttempts, undefined);
  assert.equal(sent.admin.length, 0);
});

test('a failed status check on a superseded paid notification asks the gateway to retry', async () => {
  const world = fakeWorld();
  const status = await deliver(world, freshSent(), OLD_ATTEMPT, {
    confirmation: { confirmed: false, reason: 'request-failed' },
  });
  assert.equal(status, 503);
});

test('a superseded non-paid notification is still ignored', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  assert.equal(await deliver(world, sent, OLD_ATTEMPT, { rawStatus: 'cancelled' }), 200);
  const order = world.docs.vendorStandOrders[VSID];
  assert.equal(order.status, 'pending');
  assert.equal(order.supersededPaidAttempts, undefined);
  assert.equal(sent.admin.length, 0);
});

test('regression: the current attempt paying settles exactly as before, with no marker', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  assert.equal(await deliver(world, sent, CURRENT_ATTEMPT), 200);
  const order = world.docs.vendorStandOrders[VSID];
  assert.equal(order.status, 'paid');
  assert.equal(order.supersededPaidAttempts, undefined);
  assert.equal(world.docs.vendorSubmissions[VSID].paymentReceived, true);
  assert.equal(sent.admin.length, 1);
  assert.equal(sent.vendor.length, 1);
});

test('a second, different superseded attempt gets its own entry and its own notice', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  await deliver(world, sent, OLD_ATTEMPT);
  await deliver(world, sent, 'attemptZ');
  const map = world.docs.vendorStandOrders[VSID].supersededPaidAttempts;
  assert.deepEqual(Object.keys(map).sort(), [OLD_ATTEMPT, 'attemptZ']);
  assert.equal(sent.admin.length, 2);
  assert.equal(world.docs.vendorStandOrders[VSID].status, 'pending');
});

test('an order already settled by one attempt records a paid notification for a different attempt', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  await deliver(world, sent, CURRENT_ATTEMPT);
  assert.equal(sent.admin.length, 1);
  assert.equal(await deliver(world, sent, OLD_ATTEMPT), 200);
  const order = world.docs.vendorStandOrders[VSID];
  assert.equal(order.status, 'paid');
  assert.ok(order.supersededPaidAttempts[OLD_ATTEMPT]);
  assert.equal(sent.admin.length, 2, 'the second charge reaches an admin');
  assert.equal(await deliver(world, sent, OLD_ATTEMPT), 200);
  assert.equal(sent.admin.length, 2, 'replay is silent');
});

test('a replay of the settling attempt on a paid order stays a silent no-op', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  await deliver(world, sent, CURRENT_ATTEMPT);
  await deliver(world, sent, CURRENT_ATTEMPT);
  assert.equal(world.docs.vendorStandOrders[VSID].supersededPaidAttempts, undefined);
  assert.equal(sent.admin.length, 1);
});

const setOrder = (world, patch) => Object.assign(world.docs.vendorStandOrders[VSID], patch);

test('current attempt failed, then an old attempt pays: recorded and noticed', async () => {
  const world = fakeWorld();
  setOrder(world, { status: 'failed' });
  const sent = freshSent();
  assert.equal(await deliver(world, sent, OLD_ATTEMPT), 200);
  assert.ok(world.docs.vendorStandOrders[VSID].supersededPaidAttempts[OLD_ATTEMPT]);
  assert.equal(world.docs.vendorStandOrders[VSID].status, 'failed');
  assert.equal(sent.admin.length, 1);
});

test('current attempt cancelled, then an old attempt pays: recorded and noticed', async () => {
  const world = fakeWorld();
  setOrder(world, { status: 'cancelled' });
  const sent = freshSent();
  await deliver(world, sent, OLD_ATTEMPT);
  assert.ok(world.docs.vendorStandOrders[VSID].supersededPaidAttempts[OLD_ATTEMPT]);
  assert.equal(sent.admin.length, 1);
});

test('the current attempt paying after its own order failed is recorded, not dropped', async () => {
  const world = fakeWorld();
  setOrder(world, { status: 'failed' });
  const sent = freshSent();
  await deliver(world, sent, CURRENT_ATTEMPT);
  assert.ok(world.docs.vendorStandOrders[VSID].supersededPaidAttempts[CURRENT_ATTEMPT]);
  assert.equal(world.docs.vendorStandOrders[VSID].status, 'failed');
  assert.equal(sent.admin.length, 1);
});

test('gateway switched between attempts: the old attempt paid on its own gateway is recorded', async () => {
  const world = fakeWorld();
  setOrder(world, { gateway: 'other' });
  const sent = freshSent();
  assert.equal(await deliver(world, sent, OLD_ATTEMPT), 200);
  const entry = world.docs.vendorStandOrders[VSID].supersededPaidAttempts[OLD_ATTEMPT];
  assert.equal(entry.gateway, 'fake');
  assert.equal(world.docs.vendorStandOrders[VSID].status, 'pending');
  assert.equal(sent.admin.length, 1);
});

test('admin email fails after the commit: a replay sends it and stamps noticeSentAt', async () => {
  const world = fakeWorld();
  const failing = { ...freshSent(), failAdmin: true };
  assert.equal(await deliver(world, failing, OLD_ATTEMPT), 200);
  let entry = world.docs.vendorStandOrders[VSID].supersededPaidAttempts[OLD_ATTEMPT];
  assert.equal(entry.noticeSentAt, null);
  const sent = freshSent();
  assert.equal(await deliver(world, sent, OLD_ATTEMPT), 200);
  entry = world.docs.vendorStandOrders[VSID].supersededPaidAttempts[OLD_ATTEMPT];
  assert.notEqual(entry.noticeSentAt, null);
  assert.equal(sent.admin.length, 1);
  assert.equal(Object.keys(world.docs.vendorStandOrders[VSID].supersededPaidAttempts).length, 1);
});

test('replay after noticeSentAt is silent and makes no gateway call', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  await deliver(world, sent, OLD_ATTEMPT);
  world.confirmCalls.n = 0;
  await deliver(world, sent, OLD_ATTEMPT);
  assert.equal(world.confirmCalls.n, 0);
  assert.equal(sent.admin.length, 1);
});

test('attempts A and B both paid while C is current: both recorded', async () => {
  const world = fakeWorld();
  setOrder(world, { attemptId: 'attemptC' });
  const sent = freshSent();
  await deliver(world, sent, 'attemptA');
  await deliver(world, sent, 'attemptB');
  assert.deepEqual(
    Object.keys(world.docs.vendorStandOrders[VSID].supersededPaidAttempts).sort(),
    ['attemptA', 'attemptB'],
  );
  assert.equal(world.docs.vendorStandOrders[VSID].status, 'pending');
  assert.equal(sent.admin.length, 2);
});

test('an unverified notification writes nothing', async () => {
  const world = fakeWorld();
  const sent = freshSent();
  const POST = loadHandler(sent);
  const unverified = {
    id: 'fake',
    verifyNotification: async () => ({ verified: false, reason: 'bad-signature', reference: `VSO-${VSID}::${OLD_ATTEMPT}` }),
  };
  const response = await POST(unverified, { headers: new Headers() }, { db: world.db });
  assert.equal(response.status, 200);
  assert.equal(world.docs.vendorStandOrders[VSID].supersededPaidAttempts, undefined);
  assert.equal(sent.admin.length, 0);
});
