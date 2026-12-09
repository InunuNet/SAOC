import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ticketPurchaseLines, type PurchaseLine } from '@/lib/analytics/purchase-facts';
import { buildEvent, MAX_ITEMS, purchaseAllowed } from '@/lib/analytics/sanitise';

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

type Position = { ticketType: string; amount: number };

// Every valid order must yield a built event within MAX_ITEMS whose lines add up to value to the cent.
function assertEventSumsToTotal(positions: readonly Position[]) {
  const totalCents = positions.reduce((sum, position) => sum + Math.round(position.amount * 100), 0);
  const total = positions.reduce((sum, position) => sum + position.amount, 0);
  const lines = ticketPurchaseLines(positions);
  assert.ok(lines.length <= MAX_ITEMS, `${lines.length} lines exceed MAX_ITEMS`);
  const event = ticketPurchaseEvent(lines, total);
  assert.ok(event, 'the purchase event must be built');
  assert.equal(Math.round((event.params.value as number) * 100), totalCents);
  const items = event.params.items as { quantity: number; price: number }[];
  const itemsCents = items.reduce((sum, item) => sum + item.quantity * Math.round(item.price * 100), 0);
  assert.equal(itemsCents, totalCents);
  assert.equal(items.reduce((sum, item) => sum + item.quantity, 0) >= 1, true);
}

test('11 positions of one type at 11 distinct prices still build a purchase (value 165)', () => {
  const positions = Array.from({ length: 11 }, (_, i) => ({ ticketType: 'day', amount: 10 + i }));
  assertEventSumsToTotal(positions);
  assert.deepEqual(ticketPurchaseLines(positions), [{ quantity: 1, price: 165 }]);
});

test('a 20-position order with 20 distinct prices builds a purchase', () => {
  const positions = Array.from({ length: 20 }, (_, i) => ({
    ticketType: i % 2 === 0 ? 'day' : 'weekend',
    amount: 10.01 + i,
  }));
  assertEventSumsToTotal(positions);
});

test('6 ticket types at 2 prices each (12 pairs) build a purchase', () => {
  const positions = ['a', 'b', 'c', 'd', 'e', 'f'].flatMap((ticketType, i) => [
    { ticketType, amount: 20 + i },
    { ticketType, amount: 30.5 + i },
  ]);
  assertEventSumsToTotal(positions);
});

test('more than MAX_ITEMS ticket types merge the smallest lines and still sum to the total', () => {
  const positions = Array.from({ length: 15 }, (_, i) => ({
    ticketType: `type-${i}`,
    amount: 5.05 + i * 1.11,
  }));
  assertEventSumsToTotal(positions);
});

test('a single-price order keeps one line per type, in order, as before', () => {
  assert.deepEqual(
    ticketPurchaseLines([
      { ticketType: 'weekend', amount: 120 },
      { ticketType: 'day', amount: 60 },
      { ticketType: 'weekend', amount: 120 },
    ]),
    [
      { quantity: 2, price: 120 },
      { quantity: 1, price: 60 },
    ],
  );
});
