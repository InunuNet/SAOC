import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ticketPurchaseLines, type PurchaseLine } from '@/lib/analytics/purchase-facts';
import { buildEvent, purchaseAllowed } from '@/lib/analytics/sanitise';

// Mirrors <PurchaseEvent>: nothing is built unless purchaseAllowed, then the closed schema decides.
function ticketPurchaseEvent(items: readonly PurchaseLine[], total: number) {
  const facts = { total, paid: true, realness: 'real', testMode: false };
  if (!purchaseAllowed(facts)) return null;
  return buildEvent('purchase', {
    currency: 'ZAR',
    value: total,
    items: items.map((item) => ({ item_id: 'ticket', quantity: item.quantity, price: item.price })),
  });
}

test('a mixed-price ticket type still builds a purchase whose value is the order total', () => {
  // 3 tickets of one type totalling R100.00: the old per-type average was 33.3333.. and failed isMoney.
  const positions = [
    { ticketType: 'day', amount: 33.33 },
    { ticketType: 'day', amount: 33.33 },
    { ticketType: 'day', amount: 33.34 },
  ];
  const total = positions.reduce((sum, position) => sum + position.amount, 0);
  const lines = ticketPurchaseLines(positions);
  assert.deepEqual(lines, [
    { quantity: 2, price: 33.33 },
    { quantity: 1, price: 33.34 },
  ]);

  const event = ticketPurchaseEvent(lines, total);
  assert.ok(event, 'the purchase event must be built');
  assert.equal(event.params.value, 100);
  const items = event.params.items as { quantity: number; price: number }[];
  const itemsSum = items.reduce((sum, item) => sum + item.quantity * item.price, 0);
  assert.equal(Math.round(itemsSum * 100), 10000);
});

test('equal-price tickets of one type stay one line, and types stay apart', () => {
  const lines = ticketPurchaseLines([
    { ticketType: 'day', amount: 50 },
    { ticketType: 'day', amount: 50 },
    { ticketType: 'weekend', amount: 50 },
  ]);
  assert.deepEqual(lines, [
    { quantity: 2, price: 50 },
    { quantity: 1, price: 50 },
  ]);
});
