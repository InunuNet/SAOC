import assert from 'node:assert/strict';
import test from 'node:test';

import { Timestamp } from 'firebase-admin/firestore';

import { FakeDb } from '../contracts/checks/launch-weekend/f31/_lib.mts';
import {
  markOrderAndPositionPaidByPaymentId,
  releaseCancelledOrderHoldByPaymentId,
} from './orders';

const REF = 'SAOC-2027-REF1';
const HOLD_MS = 30 * 60_000;

function fixture(over: { gateway?: string; status?: string } = {}): FakeDb {
  const db = new FakeDb();
  const expiresAt = Timestamp.fromMillis(Date.now() + HOLD_MS);
  const status = over.status ?? 'reserved';
  db.seed('orders', 'o1', {
    m_payment_id: REF, gateway: over.gateway ?? 'ozow', status, amount: 100, expiresAt,
    buyerEmail: 'b@example.test', buyerName: 'B',
  });
  for (const id of ['p1', 'p2']) {
    db.seed('tickets', id, { orderId: 'o1', status, expiresAt, bookingRef: id, attendeeName: 'A' });
  }
  return db;
}

const release = (db: FakeDb, over: Record<string, unknown> = {}) =>
  releaseCancelledOrderHoldByPaymentId(
    { orderId: 'o1', m_payment_id: REF, now: Timestamp.now(), expectedGateway: 'ozow', ...over },
    { db: db as never }
  );
const millis = (value: unknown): number => (value as Timestamp).toMillis();

test('a verified Cancelled sets expiresAt to now on the order and every position', async () => {
  const db = fixture();
  const before = Date.now();
  const outcome = await release(db);
  assert.equal(outcome.released, true);
  for (const doc of [db.read('orders', 'o1'), db.read('tickets', 'p1'), db.read('tickets', 'p2')]) {
    assert.ok(millis(doc?.expiresAt) <= Date.now());
    assert.ok(millis(doc?.expiresAt) >= before);
    assert.equal(doc?.status, 'reserved');
  }
});

test('replay of the same Cancelled writes nothing', async () => {
  const db = fixture();
  await release(db);
  const snapshot = JSON.stringify([db.read('orders', 'o1'), db.read('tickets', 'p1')]);
  const replay = await release(db, { now: Timestamp.fromMillis(Date.now() + 5_000) });
  assert.deepEqual(replay, { released: false, reason: 'already-released' });
  assert.equal(JSON.stringify([db.read('orders', 'o1'), db.read('tickets', 'p1')]), snapshot);
});

test('a later verified Complete still settles an order whose hold was released', async () => {
  const db = fixture();
  await release(db);
  const paid = await markOrderAndPositionPaidByPaymentId(
    { m_payment_id: REF, gatewayPaymentId: 'txn-1', now: Timestamp.now(), orderId: 'o1', expectedGateway: 'ozow' },
    { db: db as never }
  );
  assert.equal(paid.committed, true);
  assert.equal(db.read('orders', 'o1')?.status, 'paid');
  assert.equal(db.read('tickets', 'p1')?.status, 'paid');
  assert.equal(db.read('tickets', 'p2')?.status, 'paid');
});

test('regression: a normal Complete settles exactly as before, expiry untouched', async () => {
  const db = fixture();
  const expiry = millis(db.read('orders', 'o1')?.expiresAt);
  const paid = await markOrderAndPositionPaidByPaymentId(
    { m_payment_id: REF, gatewayPaymentId: 'txn-1', now: Timestamp.now(), orderId: 'o1', expectedGateway: 'ozow' },
    { db: db as never }
  );
  assert.equal(paid.committed, true);
  const order = db.read('orders', 'o1');
  assert.equal(order?.status, 'paid');
  assert.equal(order?.gatewayPaymentId, 'txn-1');
  assert.equal(millis(order?.expiresAt), expiry);
  assert.equal(millis(db.read('tickets', 'p1')?.expiresAt), expiry);
});

test('refusals leave every document untouched', async () => {
  const cases: Array<[string, FakeDb, Record<string, unknown>, string]> = [
    ['gateway mismatch', fixture({ gateway: 'payfast' }), {}, 'order-gateway-mismatch'],
    ['payment id mismatch', fixture(), { m_payment_id: 'SAOC-2027-OTHER' }, 'order-payment-id-mismatch'],
    ['already paid', fixture({ status: 'paid' }), {}, 'order-not-reserved'],
  ];
  for (const [name, db, over, reason] of cases) {
    const snapshot = JSON.stringify([db.read('orders', 'o1'), db.read('tickets', 'p1')]);
    const outcome = await release(db, over);
    assert.deepEqual(outcome, { released: false, reason }, name);
    assert.equal(JSON.stringify([db.read('orders', 'o1'), db.read('tickets', 'p1')]), snapshot, name);
  }
});
