// Stranded-alert noise: a gateway-reported cancel/fail/abandon is recorded beside the order
// (status untouched) so reconciliation skips it, a replay is harmless, a late Complete still
// settles, and a genuinely silent abandoned order alerts exactly once across repeated runs.
// Drives the REAL notification handler, the REAL lib/orders.ts and the REAL lib/reconciliation.ts
// against stateful in-memory Firestores; only the provider and the mailers are fakes.
//
// Run as: npx tsx --test --experimental-test-module-mocks \
//   contracts/checks/stranded-alert-noise/check-gateway-verdict.test.mjs

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const realFirestore = await import('firebase-admin/firestore');
const { Timestamp } = realFirestore;

const HOUR_MS = 60 * 60 * 1000;

const store = {
  orders: new Map(),
  tickets: new Map(),
  verdictWrites: 0,
  reads: 0,
};

function snapshot(collection, id) {
  const data = store[collection].get(id);
  return { id, exists: data !== undefined, data: () => data };
}

function matches(data, filters) {
  return filters.every(({ field, op, value }) => {
    const actual = data[field];
    const a = actual instanceof Timestamp ? actual.toMillis() : actual;
    const b = value instanceof Timestamp ? value.toMillis() : value;
    if (op === '==') return a === b;
    if (op === '<') return a < b;
    if (op === '>=') return a >= b;
    if (op === '>') return a > b;
    throw new Error(`fake does not model op '${op}'`);
  });
}

function query(name, filters) {
  const run = async () => {
    store.reads += 1;
    const docs = [...store[name].entries()]
      .filter(([, data]) => matches(data, filters))
      .map(([id]) => snapshot(name, id));
    return { empty: docs.length === 0, docs };
  };
  const q = {
    where: (field, op, value) => query(name, [...filters, { field, op, value }]),
    orderBy: () => q,
    startAfter: () => q,
    limit: () => q,
    get: run,
  };
  return q;
}

const fakeDb = {
  collection(name) {
    return {
      doc: (id) => ({
        id,
        __collection: name,
        update: async (patch) => {
          if (!store[name].has(id)) throw new Error('NOT_FOUND');
          store[name].set(id, { ...store[name].get(id), ...patch });
          if ('gatewayReportedStatus' in patch) store.verdictWrites += 1;
        },
      }),
      ...query(name, []),
    };
  },
  batch() {
    const staged = [];
    return {
      update: (ref, patch) => staged.push({ ref, patch }),
      commit: async () => {
        for (const { ref, patch } of staged) {
          store[ref.__collection].set(ref.id, { ...store[ref.__collection].get(ref.id), ...patch });
        }
      },
    };
  },
  async runTransaction(fn) {
    const staged = [];
    const transaction = {
      get: async (ref) => snapshot(ref.__collection, ref.id),
      update: (ref, patch) => staged.push({ ref, patch }),
    };
    const result = await fn(transaction);
    for (const { ref, patch } of staged) {
      store[ref.__collection].set(ref.id, { ...store[ref.__collection].get(ref.id), ...patch });
    }
    return result;
  },
};

mock.module('firebase-admin/firestore', {
  exports: { ...realFirestore, getFirestore: () => fakeDb },
});
mock.module(new URL('../../../lib/firebase-admin.ts', import.meta.url).href, {
  exports: { initAdmin: () => ({}) },
});
mock.module(new URL('../../../lib/confirmation-email.ts', import.meta.url).href, {
  exports: {
    sendConfirmationEmail: async () => {},
    deliverConfirmationEmailAfterCommit: async (send, onError) => {
      try {
        await send();
      } catch (error) {
        onError(error);
      }
    },
  },
});
mock.module(new URL('../../../lib/ticket-sale-admin-notice.ts', import.meta.url).href, {
  exports: { sendTicketSaleAdminNotice: async () => {} },
});
mock.module(new URL('../../../lib/ticket-pdf-data.ts', import.meta.url).href, {
  exports: { loadChosenDays: async () => new Map() },
});

const { POST } = await import('../../../lib/tickets-notification.ts');
const { findStrandedOrders, filterOrdersNeedingAlert, markOrdersAlerted } = await import(
  '../../../lib/reconciliation.ts'
);

const REFERENCE = 'SAOC-2027-VERDICT001';
const ORDER_ID = 'order-v1';

function resetOrder(overrides = {}) {
  store.orders.clear();
  store.tickets.clear();
  store.verdictWrites = 0;
  store.orders.set(ORDER_ID, {
    status: 'reserved',
    m_payment_id: REFERENCE,
    gateway: 'ozow',
    amount: 10,
    expectedGatewayAmount: null,
    buyerEmail: 'buyer@saoc-check.invalid',
    buyerName: 'Buyer',
    recoveryToken: null,
    expiresAt: Timestamp.fromMillis(Date.now() - HOUR_MS),
    reconciliationAlertedAt: null,
    ...overrides,
  });
  store.tickets.set('pos-v1', {
    bookingRef: 'pos-v1',
    orderId: ORDER_ID,
    status: 'reserved',
    attendeeName: 'Buyer',
    ticketType: 'general-admission',
  });
}

const STATUS_BY_RAW = { Complete: 'paid', Cancelled: 'cancelled', Error: 'failed', Abandoned: 'abandoned' };
function providerFor(rawStatus) {
  return {
    id: 'ozow',
    verifyNotification: async () => ({
      verified: true,
      notification: {
        reference: REFERENCE,
        rawStatus,
        grossAmount: '10.00',
        grossAmountCents: 1000,
        gatewayPaymentId: 'tx-v1',
        sourceIp: null,
        sourceIpTrusted: true,
        raw: {},
      },
    }),
    mapStatus: (raw) => STATUS_BY_RAW[raw] ?? 'unknown',
    confirmNotification: async () => ({ confirmed: true }),
  };
}
const request = { text: async () => 'body', headers: new Headers() };

async function strandedNow() {
  return findStrandedOrders(Timestamp.now(), { db: fakeDb });
}

test('a cancel notification records the verdict, keeps status reserved, and is not stranded', async () => {
  resetOrder();
  assert.equal((await strandedNow()).length, 1, 'control: an unreported expired order is stranded');
  const response = await POST(providerFor('Cancelled'), request);
  assert.equal(response.status, 200);
  const order = store.orders.get(ORDER_ID);
  assert.equal(order.status, 'reserved', 'status is never changed by a cancel');
  assert.equal(order.gatewayReportedStatus, 'cancelled');
  assert.ok(order.gatewayReportedAt instanceof Timestamp, 'server timestamp recorded');
  assert.equal(Object.values(order).includes(undefined), false, 'no undefined written');
  assert.equal((await strandedNow()).length, 0, 'a gateway-reported cancel is not stranded');
});

test('an abandoned order with no notification alerts exactly once across repeated runs', async () => {
  resetOrder();
  let emailsSent = 0;
  for (let run = 0; run < 5; run += 1) {
    const needing = filterOrdersNeedingAlert(await strandedNow(), Timestamp.now());
    if (needing.length > 0) {
      emailsSent += 1;
      await markOrdersAlerted(needing.map((o) => o.orderId), Timestamp.now(), { db: fakeDb });
    }
  }
  assert.equal(emailsSent, 1, 'one alert, not one per run');
  // Even far in the future (past the old 6h window) the order stays silent.
  const later = Timestamp.fromMillis(Date.now() + 30 * HOUR_MS);
  assert.equal(filterOrdersNeedingAlert(await strandedNow(), later).length, 0);
});

test('a cancel followed by a late Complete still settles the order', async () => {
  resetOrder();
  await POST(providerFor('Cancelled'), request);
  assert.equal(store.orders.get(ORDER_ID).status, 'reserved');
  const response = await POST(providerFor('Complete'), request);
  assert.equal(response.status, 200);
  assert.equal(store.orders.get(ORDER_ID).status, 'paid');
  assert.equal(store.tickets.get('pos-v1').status, 'paid');
});

test('a replayed cancel does not error and writes the verdict once', async () => {
  resetOrder();
  const first = await POST(providerFor('Cancelled'), request);
  const replay = await POST(providerFor('Cancelled'), request);
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.equal(store.verdictWrites, 1, 'the replay is a no-op');
  assert.equal(store.orders.get(ORDER_ID).gatewayReportedStatus, 'cancelled');
});

// Absolute read budget for one non-paid notification: the handler's own order lookup (one query)
// and nothing else. Counted absolutely so a verdict write that adds a read fails even if the
// already-recorded path were to add the same read.
const READS_PER_NON_PAID_NOTIFICATION = 1;

test('a verdict write adds no read beyond the handler lookup', async () => {
  resetOrder();
  store.reads = 0;
  await POST(providerFor('Error'), request);
  assert.equal(store.verdictWrites, 1, 'control: the verdict was written');
  assert.equal(store.reads, READS_PER_NON_PAID_NOTIFICATION, 'absolute reads for a recorded verdict');
  resetOrder({ gatewayReportedStatus: 'failed' });
  store.reads = 0;
  await POST(providerFor('Error'), request);
  assert.equal(store.verdictWrites, 0, 'control: nothing written when already recorded');
  assert.equal(store.reads, READS_PER_NON_PAID_NOTIFICATION, 'absolute reads for a replay');
});

test('an unknown or pending status records no verdict', async () => {
  for (const [raw, mapped] of [['Whatever', 'unknown'], ['Pending', 'pending']]) {
    resetOrder();
    const provider = providerFor(raw);
    provider.mapStatus = () => mapped;
    const response = await POST(provider, request);
    assert.equal(response.status, 200);
    assert.equal(store.verdictWrites, 0, `${mapped} must not write a verdict`);
    assert.equal(store.orders.get(ORDER_ID).gatewayReportedStatus, undefined);
    if (mapped === 'unknown') {
      assert.equal((await strandedNow()).length, 1, 'unknown leaves the order stranded');
    }
  }
});

test('only a cancel suppresses the alert: failed and abandoned still alert, once', async () => {
  for (const [raw, expected] of [['Error', 'failed'], ['Abandoned', 'abandoned']]) {
    resetOrder();
    await POST(providerFor(raw), request);
    assert.equal(store.orders.get(ORDER_ID).gatewayReportedStatus, expected, 'verdict is recorded');
    const stranded = await strandedNow();
    assert.equal(stranded.length, 1, `${expected} is still reported as stranded`);
    await markOrdersAlerted(stranded.map((o) => o.orderId), Timestamp.now(), { db: fakeDb });
    assert.equal(filterOrdersNeedingAlert(await strandedNow()).length, 0, 'second run is silent');
  }
});

test('the candidate ceiling counts skipped documents, so reads stay capped', async () => {
  const { STRANDED_CANDIDATE_CEILING, STRANDED_PAGE_SIZE } = await import(
    '../../../lib/reconciliation.ts'
  );
  const total = STRANDED_CANDIDATE_CEILING + 200;
  const docs = Array.from({ length: total }, (_, index) => ({
    id: `c-${index}`,
    data: () => ({ status: 'reserved', gatewayReportedStatus: 'cancelled' }),
  }));
  let docsServed = 0;
  const pager = (offset, size) => ({
    startAfter: (cursor) => pager(docs.findIndex((d) => d.id === cursor.id) + 1, size),
    limit: (count) => pager(offset, count),
    get: async () => {
      const page = docs.slice(offset, offset + size);
      docsServed += page.length;
      return { empty: page.length === 0, docs: page };
    },
  });
  const pagedDb = {
    collection: () => ({
      where: () => ({
        where: () => ({ where: () => ({ orderBy: () => pager(0, STRANDED_PAGE_SIZE) }) }),
      }),
    }),
  };
  const found = await findStrandedOrders(Timestamp.now(), { db: pagedDb });
  assert.equal(found.length, 0, 'every cancelled order is skipped');
  assert.equal(docsServed, STRANDED_CANDIDATE_CEILING, 'reads stop at the ceiling, skips included');
});

test('a verdict from a different gateway than the order is ignored', async () => {
  resetOrder({ gateway: 'other-gateway' });
  const response = await POST(providerFor('Cancelled'), request);
  assert.equal(response.status, 200);
  assert.equal(store.verdictWrites, 0);
  assert.equal(store.orders.get(ORDER_ID).gatewayReportedStatus, undefined);
});
