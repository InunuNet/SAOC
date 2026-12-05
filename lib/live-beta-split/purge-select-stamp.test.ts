/**
 * live-beta-split F4 -- the go-live purge reads the environment stamp through envOfPaymentRecord
 * only. It deletes a record only when the stamp reads 'beta' (true or missing); a malformed
 * stamp is never selected and is listed apart; a child follows its own stamp, not its parent's.
 * Pure: a snapshot in, a selection out. No Firestore, no network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { hardGuard, selectPurge, type PurgeDoc, type Snapshot } from '../../scripts/ops/purge-select.mts';

const NOW = '2027-01-10T10:00:00.000Z';
const LAPSED = '2027-01-09T10:00:00.000Z';

function snapshot(
  orders: Record<string, PurgeDoc>,
  tickets: Record<string, PurgeDoc> = {},
  vendorStandOrders: Record<string, PurgeDoc> = {},
): Snapshot {
  return { now: NOW, projectId: 'fake', collections: { orders, tickets, vendorStandOrders } };
}

const MALFORMED: ReadonlyArray<[string, unknown]> = [
  ['null', null],
  ['"false"', 'false'],
  ['0', 0],
  ['1', 1],
];

function selectedIds(snap: Snapshot): string[] {
  return Object.values(selectPurge(snap, NOW).classes).flatMap((c) => c.docs.map((d) => `${d.collection}/${d.id}`));
}

for (const [label, stamp] of MALFORMED) {
  test(`malformed stamp ${label}: never selected, listed apart`, () => {
    const snap = snapshot(
      { o1: { status: 'paid', issuedInTestMode: stamp, expectedGatewayAmount: 0.01 } },
      { t1: { orderId: 'gone', status: 'reserved', issuedInTestMode: stamp, expiresAt: LAPSED } },
      { v1: { status: 'paid', issuedInTestMode: stamp, expectedGatewayAmount: 0.01 } },
    );
    assert.deepEqual(selectedIds(snap), []);
    const refs = selectPurge(snap, NOW).heldBack.malformedEnvironmentStamp.map((r) => `${r.collection}/${r.id}`);
    assert.deepEqual(refs.sort(), ['orders/o1', 'tickets/t1', 'vendorStandOrders/v1']);
    assert.equal(hardGuard('orders', snap.collections.orders.o1, NOW, { parentIsTest: true }).ok, false);
  });
}

test('beta stamps (true, or missing with the sandbox amount) are selected; live is not', () => {
  const snap = snapshot({
    beta: { status: 'paid', issuedInTestMode: true },
    legacy: { status: 'paid', expectedGatewayAmount: 0.01 },
    live: { status: 'paid', issuedInTestMode: false, expectedGatewayAmount: 0.01 },
  });
  assert.deepEqual(selectedIds(snap).sort(), ['orders/beta', 'orders/legacy']);
});

test('a child follows its own stamp, not its parent', () => {
  const snap = snapshot(
    { parent: { status: 'paid', issuedInTestMode: true } },
    {
      kid: { orderId: 'parent', status: 'paid', issuedInTestMode: true },
      liveKid: { orderId: 'parent', status: 'paid', issuedInTestMode: false },
      oddKid: { orderId: 'parent', status: 'paid', issuedInTestMode: null },
    },
  );
  assert.deepEqual(selectedIds(snap).sort(), ['orders/parent', 'tickets/kid']);
  assert.equal(hardGuard('tickets', snap.collections.tickets.liveKid, NOW, { parentIsTest: true }).ok, false);
  assert.equal(hardGuard('tickets', snap.collections.tickets.oddKid, NOW, { parentIsTest: true }).ok, false);
  assert.equal(hardGuard('tickets', snap.collections.tickets.kid, NOW, { parentIsTest: true }).ok, true);
});
