#!/usr/bin/env node
// order-reconciliation F1 — proves the detection pipeline (findStrandedOrders +
// filterOrdersNeedingAlert, lib/reconciliation.ts) against a FAKE, in-memory Firestore-shaped
// store — never live Firestore — same technique as
// contracts/checks/ticketing-f8-comp-tickets/check-pair-write-atomicity.mjs.
//
// Five scenarios, each a real defeating-mutation target:
//   (1) reserved + expired            -> MUST be detected (the actual bug: a stranded order).
//   (2) reserved + NOT yet expired    -> MUST NOT be detected. This is the abandoned-checkout
//       negative control the mission brief calls out as "the crux of this feature" — a
//       detector that flags every 'reserved' order regardless of expiresAt would pass (1) but
//       fail this, and would spam a human with every mid-checkout customer.
//   (3) paid, with an old expiresAt   -> MUST NOT be detected. A detector that queries only on
//       expiresAt (forgetting the status=='reserved' filter) passes (1) but fails this.
//   (4) reserved + expired + alerted moments ago -> MUST be excluded by
//       filterOrdersNeedingAlert. Proves the idempotency guard: re-running reconciliation
//       seconds apart must not re-alert on the same order every time.
//   (5) reserved + expired + alerted long ago -> MUST ALSO be excluded. Alerts are once per
//       order (the 6-hour re-alert window was removed: one abandoned checkout used to send ~28
//       emails across the 7-day lookback).
//   (6) reserved + expired + gatewayReportedStatus set -> MUST NOT be detected by
//       findStrandedOrders: the gateway said the buyer cancelled. (failed and abandoned still alert, once.)
//
// Run as: npx tsx .agent/memory/project/specs/order-reconciliation/goldens/check-detects-stranded-orders.mjs

import {
  findStrandedOrders,
  filterOrdersNeedingAlert,
} from '../../../../../../lib/reconciliation.ts';
import { Timestamp } from 'firebase-admin/firestore';

const failures = [];

const NOW_MS = Date.parse('2026-08-19T12:00:00Z');
const NOW = Timestamp.fromMillis(NOW_MS);

const ONE_HOUR_MS = 60 * 60 * 1000;

// A minimal Firestore-shaped fake supporting chained equality/less-than `where()` + `get()`,
// matching the read surface lib/reconciliation.ts's findStrandedOrders needs. Filters are
// applied in-memory against a flat array of fixture docs — this is a model of Firestore's
// documented query semantics, not a reimplementation of the detection business logic itself.
class FakeFirestore {
  constructor(docs) {
    this.docs = docs;
  }

  collection(name) {
    if (name !== 'orders') throw new Error(`unexpected collection queried: '${name}'`);
    return makeQuery(this.docs, []);
  }
}

function makeQuery(docs, filters, state = {}) {
  const ms = (v) => (v instanceof Timestamp ? v.toMillis() : v);
  return {
    where(field, op, value) {
      return makeQuery(docs, [...filters, { field, op, value }], state);
    },
    orderBy(field, dir = 'asc') {
      return makeQuery(docs, filters, { ...state, orderBy: { field, dir } });
    },
    startAfter(snapshot) {
      return makeQuery(docs, filters, { ...state, after: snapshot.id });
    },
    limit(n) {
      return makeQuery(docs, filters, { ...state, limit: n });
    },
    async get() {
      let matched = docs.filter((doc) =>
        filters.every(({ field, op, value }) => {
          const actualMs = ms(doc[field]);
          const expectedMs = ms(value);
          if (op === '==') return actualMs === expectedMs;
          if (op === '<') return actualMs < expectedMs;
          if (op === '>') return actualMs > expectedMs;
          throw new Error(`FakeFirestore does not model op '${op}'`);
        })
      );
      if (state.orderBy) {
        const { field, dir } = state.orderBy;
        const sign = dir === 'desc' ? -1 : 1;
        matched = [...matched].sort(
          (x, y) => sign * (ms(x[field]) - ms(y[field])) || x.id.localeCompare(y.id)
        );
      }
      if (state.after !== undefined) {
        matched = matched.slice(matched.findIndex((d) => d.id === state.after) + 1);
      }
      if (state.limit !== undefined) matched = matched.slice(0, state.limit);
      return {
        empty: matched.length === 0,
        docs: matched.map((doc) => ({ id: doc.id, exists: true, data: () => doc })),
      };
    },
  };
}

function order(id, overrides) {
  return {
    id,
    showId: 'nationalShow',
    buyerName: 'Test Buyer',
    buyerEmail: 'buyer@example.com',
    amount: 250,
    status: 'reserved',
    expiresAt: Timestamp.fromMillis(NOW_MS - ONE_HOUR_MS),
    idempotencyKey: `key-${id}`,
    purchasedAt: null,
    gateway: 'payfast',
    gatewayPaymentId: null,
    m_payment_id: `SAOC-${id}`,
    pf_payment_id: null,
    reconciliationAlertedAt: null,
    ...overrides,
  };
}

const fixtures = [
  order('stranded-expired', {}), // (1)
  order('reserved-not-expired', { expiresAt: Timestamp.fromMillis(NOW_MS + ONE_HOUR_MS) }), // (2)
  order('paid-old-expiry', {
    status: 'paid',
    expiresAt: Timestamp.fromMillis(NOW_MS - 30 * ONE_HOUR_MS),
    purchasedAt: Timestamp.fromMillis(NOW_MS - 30 * ONE_HOUR_MS),
  }), // (3)
  order('recently-alerted', {
    reconciliationAlertedAt: Timestamp.fromMillis(NOW_MS - 5 * 60 * 1000), // 5 min ago
  }), // (4)
  order('alerted-long-ago', {
    reconciliationAlertedAt: Timestamp.fromMillis(NOW_MS - 30 * ONE_HOUR_MS),
  }), // (5)
  order('gateway-cancelled', {
    gatewayReportedStatus: 'cancelled',
    gatewayReportedAt: Timestamp.fromMillis(NOW_MS - ONE_HOUR_MS),
  }), // (6)
];

const store = new FakeFirestore(fixtures);

const stranded = await findStrandedOrders(NOW, { db: store });
const strandedIds = stranded.map((o) => o.orderId).sort();

const expectedStrandedIds = [
  'alerted-long-ago',
  'recently-alerted',
  'stranded-expired',
].sort();
if (JSON.stringify(strandedIds) !== JSON.stringify(expectedStrandedIds)) {
  failures.push(
    `findStrandedOrders returned [${strandedIds.join(', ')}], expected [${expectedStrandedIds.join(', ')}] ` +
      "— it must select status=='reserved' AND expiresAt < now, nothing more and nothing less."
  );
}

const needingAlert = filterOrdersNeedingAlert(stranded, NOW);
const needingAlertIds = needingAlert.map((o) => o.orderId).sort();
const expectedNeedingAlertIds = ['stranded-expired'];
if (JSON.stringify(needingAlertIds) !== JSON.stringify(expectedNeedingAlertIds)) {
  failures.push(
    `filterOrdersNeedingAlert returned [${needingAlertIds.join(', ')}], expected ` +
      `[${expectedNeedingAlertIds.join(', ')}] — any order already alerted must be excluded.`
  );
}

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  console.error(`\n${failures.length} assertion(s) failed.`);
  process.exit(1);
}

console.log(
  'PASS: findStrandedOrders() selects exactly the reserved+expired orders (not abandoned ' +
    'mid-checkout carts, not paid orders with a stale old expiry) and filterOrdersNeedingAlert() ' +
    'alerts each order once, and gateway-reported cancellations are skipped — proven against ' +
    'a fake store, never live Firestore.'
);
process.exit(0);
