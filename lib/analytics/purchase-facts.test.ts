import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  standOrderFactsOf,
  standPurchaseFacts,
  ticketPurchaseLines,
  type PurchaseFactsInput,
} from '@/lib/analytics/purchase-facts';
import { buildEvent, purchaseAllowed } from '@/lib/analytics/sanitise';

// Mirrors <PurchaseEvent>: nothing is built unless purchaseAllowed, then the closed schema decides.
function purchaseEventFor(facts: PurchaseFactsInput, itemId: 'ticket' | 'stand') {
  if (!purchaseAllowed(facts)) return null;
  return buildEvent('purchase', {
    currency: 'ZAR',
    value: facts.total,
    items: facts.items.map((item) => ({ item_id: itemId, quantity: item.quantity, price: item.price })),
  });
}

const liveFacts = (items: PurchaseFactsInput['items'], total: number): PurchaseFactsInput => ({
  total,
  items,
  paid: true,
  realness: 'real',
  testMode: false,
});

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

  const event = purchaseEventFor(liveFacts(lines, total), 'ticket');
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

const paidLiveOrder = { orderId: 'sub-1', status: 'paid', amount: 1250, issuedInTestMode: false };

test('a live paid stand order builds exactly one allowed purchase event', () => {
  const built = standPurchaseFacts(paidLiveOrder);
  assert.ok(built);
  const event = purchaseEventFor(built.facts, 'stand');
  assert.deepEqual(event, {
    name: 'purchase',
    params: { currency: 'ZAR', value: 1250, items: [{ item_id: 'stand', quantity: 1, price: 1250 }] },
  });
  assert.match(built.dedupeKey, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(event).includes('sub-1'));
});

test('test-mode, unstamped, unpaid and zero-amount stand orders build no purchase', () => {
  const variants = [
    { ...paidLiveOrder, issuedInTestMode: true },
    { ...paidLiveOrder, issuedInTestMode: undefined },
    { ...paidLiveOrder, issuedInTestMode: 'false' },
    { ...paidLiveOrder, status: 'pending' },
    { ...paidLiveOrder, status: 'cancelled' },
    { ...paidLiveOrder, amount: 0 },
  ];
  for (const variant of variants) {
    const built = standPurchaseFacts(variant);
    assert.equal(built === null ? null : purchaseEventFor(built.facts, 'stand'), null);
  }
  assert.equal(standPurchaseFacts({ ...paidLiveOrder, amount: undefined }), null);
  assert.equal(standPurchaseFacts({ ...paidLiveOrder, amount: Number.NaN }), null);
});

test('standOrderFactsOf copies only the four needed fields', () => {
  const facts = standOrderFactsOf('sub-1', {
    status: 'paid',
    amount: 10,
    issuedInTestMode: false,
    businessName: 'Secret Orchids',
    contactEmail: 'a@b.co',
  });
  assert.deepEqual(Object.keys(facts).sort(), ['amount', 'issuedInTestMode', 'orderId', 'status']);
});
