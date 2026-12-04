import assert from 'node:assert/strict';
import test from 'node:test';

import { getConfirmedBookingForDisplay, type OrdersFirestoreRwLike } from './orders';

// A buyer's printed reference is a TICKET reference (buyer mail, PDF and the door QR print it),
// but the confirmation lookup only matched the ORDER reference, so it answered "Booking not
// found". getConfirmedBookingForDisplay lets a ticket reference find its booking, showing only
// that ticket.

const ORDER_A = 'SAOC-2027-ORDERAAAAAAA';
const ORDER_B = 'SAOC-2027-ORDERBBBBBBB';
const A_WOSA = 'SAOC-2027-VJ966AD9FMBK';
const A_VIP = 'SAOC-2027-VIPAAAAAAAAA';
const B_DAY = 'SAOC-2027-DAYBBBBBBBBB';
const A_RESERVED = 'SAOC-2027-RESERVEDAAAA';

type Doc = Record<string, unknown>;

function fixtureDb(): OrdersFirestoreRwLike {
  const orders = new Map<string, Doc>([
    ['id-a', { m_payment_id: ORDER_A, status: 'paid' }],
    ['id-b', { m_payment_id: ORDER_B, status: 'paid' }],
  ]);
  const position = (orderId: string, name: string, status = 'paid'): Doc => ({
    orderId,
    attendeeName: name,
    ticketType: 'wosa-conference',
    amount: 100,
    status,
    chosenDay: null,
  });
  const tickets = new Map<string, Doc>([
    [A_WOSA, { ...position('id-a', 'Wosa Holder'), bookingRef: A_WOSA }],
    [A_VIP, { ...position('id-a', 'Vip Holder'), bookingRef: A_VIP }],
    [B_DAY, { ...position('id-b', 'Other Buyer'), bookingRef: B_DAY }],
    [A_RESERVED, { ...position('id-a', 'Unpaid Holder', 'reserved'), bookingRef: A_RESERVED }],
  ]);

  const snapshot = (id: string, data: Doc | undefined) => ({
    id,
    exists: data !== undefined,
    data: () => data,
  });
  const collection = (name: string) => {
    const docs = name === 'orders' ? orders : tickets;
    return {
      doc: (id?: string) => ({
        id: id ?? '',
        get: async () => snapshot(id ?? '', docs.get(id ?? '')),
      }),
      where: (field: string, _op: '==', value: unknown) => {
        const matches = [...docs.entries()].filter(([, data]) => data[field] === value);
        const result = {
          empty: matches.length === 0,
          docs: matches.map(([id, data]) => snapshot(id, data)),
        };
        return { limit: () => ({ get: async () => result }), get: async () => result };
      },
    };
  };
  // Test fake of the Firestore surface lib/orders.ts reads; transactions are never used here.
  return { collection } as unknown as OrdersFirestoreRwLike;
}

const deps = { db: fixtureDb(), generateQrDataUri: async (ref: string) => `qr:${ref}` };

test('an order reference still returns the whole order', async () => {
  const booking = await getConfirmedBookingForDisplay(ORDER_A, deps);
  assert.equal(booking?.reference, ORDER_A);
  assert.equal(booking?.viaTicketRef, undefined);
  assert.deepEqual(booking?.positions.map((p) => p.bookingRef).sort(), [A_VIP, A_WOSA].sort());
});

test('the first ticket reference printed on the mail finds its booking: that ticket only', async () => {
  const booking = await getConfirmedBookingForDisplay(A_WOSA, deps);
  assert.ok(booking, 'a printed ticket reference must not answer not found');
  assert.deepEqual(booking.positions.map((p) => p.bookingRef), [A_WOSA]);
  assert.equal(booking.positions[0]?.attendeeName, 'Wosa Holder');
  assert.equal(booking.viaTicketRef, true);
});

test('a ticket reference never exposes the order reference or its sibling tickets', async () => {
  const booking = await getConfirmedBookingForDisplay(A_WOSA, deps);
  assert.equal(booking?.reference, '');
  assert.ok(!JSON.stringify(booking).includes(ORDER_A));
  assert.ok(!JSON.stringify(booking).includes(A_VIP));
});

test('a ticket reference from order A never shows order B', async () => {
  const booking = await getConfirmedBookingForDisplay(A_VIP, deps);
  const json = JSON.stringify(booking);
  assert.ok(!json.includes(B_DAY) && !json.includes(ORDER_B) && !json.includes('Other Buyer'));
});

test('an unknown reference is not found, same as before', async () => {
  assert.equal(await getConfirmedBookingForDisplay('SAOC-2027-NOSUCHREF000', deps), null);
  assert.equal(await getConfirmedBookingForDisplay('', deps), null);
});

test('an unconfirmed ticket reference is not found', async () => {
  assert.equal(await getConfirmedBookingForDisplay(A_RESERVED, deps), null);
});

test('a ticket whose order is not paid is not found', async () => {
  const db = fixtureDb();
  const unpaid = await db.collection('orders').doc('id-a').get?.();
  const data = unpaid?.data();
  assert.ok(data);
  data['status'] = 'reserved';
  assert.equal(await getConfirmedBookingForDisplay(A_WOSA, { ...deps, db }), null);
});
