/**
 * Independent live/beta suite: every writer of an order or ticket carries the stamp, and a live
 * writer carries exactly false. A missing stamp reads as beta (env-vectors R3, K3), so a live
 * record that lost its stamp would free its seat on live and let the show oversell.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { Timestamp } from 'firebase-admin/firestore';

import { buildCompOrderInput } from '../comp-tickets';
import { buildMultiReservationDocs, buildReservationDocs } from '../checkout-reservation';
import { issuedInTestModeFor, paymentRecordHoldsSeatIn } from '../deploy-env';
import { createOrderWithPosition } from '../orders';

const ROOT = path.resolve(__dirname, '..', '..');
const ts = (seconds: number): Timestamp => Timestamp.fromMillis(seconds * 1000);

const COMMON = {
  orderId: 'order-1',
  bookingRef: 'REF1',
  showId: 'nationalShow',
  attendeeName: 'Pat',
  attendeeEmail: 'pat@example.com',
  ticketType: 'adult',
  amount: 100,
  idempotencyKey: 'key-1',
  expiresAt: ts(2000),
  recoveryToken: 'tok',
  recoveryTokenExpiresAt: ts(3000),
  now: ts(1000),
  gateway: 'ozow',
} as const;

const MODES = [
  ['live', false],
  ['sandbox', true],
] as const;

describe('the stamp helper', () => {
  test('live is exactly false and sandbox exactly true', () => {
    assert.equal(issuedInTestModeFor('live'), false);
    assert.equal(issuedInTestModeFor('sandbox'), true);
  });
});

for (const [mode, expected] of MODES) {
  describe(`a ${mode}-mode writer stamps exactly ${expected}, as an own property, on every document`, () => {
    const stamp = issuedInTestModeFor(mode);

    test('buildReservationDocs (single item)', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const docs = buildReservationDocs({ ...COMMON, issuedInTestMode: stamp } as any);
      for (const doc of [docs.order, docs.position]) {
        assert.ok(Object.hasOwn(doc, 'issuedInTestMode'));
        assert.equal(doc.issuedInTestMode, expected);
      }
    });

    test('buildMultiReservationDocs (the checkout path)', () => {
      const docs = buildMultiReservationDocs({
        reference: 'REF1',
        showId: 'nationalShow',
        orderId: 'order-1',
        lineItems: [
          { bookingRef: 'REF1', attendeeName: 'Pat', attendeeEmail: 'pat@example.com', ticketType: 'adult', amount: 100, chosenDay: null },
          { bookingRef: 'REF2', attendeeName: 'Sam', attendeeEmail: 'sam@example.com', ticketType: 'adult', amount: 100, chosenDay: null },
        ],
        idempotencyKey: 'key-1',
        expiresAt: ts(2000),
        recoveryToken: 'tok',
        recoveryTokenExpiresAt: ts(3000),
        now: ts(1000),
        gateway: 'ozow',
        issuedInTestMode: stamp,
        expectedGatewayAmount: null,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      assert.equal(docs.positions.length, 2);
      for (const doc of [docs.order, ...docs.positions]) {
        assert.ok(Object.hasOwn(doc, 'issuedInTestMode'));
        assert.equal(doc.issuedInTestMode, expected);
      }
    });

    test('buildCompOrderInput then createOrderWithPosition (the comp path)', async () => {
      const built = buildCompOrderInput({
        showId: 'nationalShow',
        attendeeName: 'Pat',
        attendeeEmail: 'pat@example.com',
        ticketType: 'adult',
        chosenDay: null,
        issuedByEmail: 'admin@example.com',
        bookingRef: 'REF1',
        now: new Date(1_000_000),
        issuedInTestMode: stamp,
      });
      assert.equal(built.issuedInTestMode, expected);

      const written: Array<Record<string, unknown>> = [];
      const ref = (id: string) => ({ id });
      const db = {
        collection: () => ({ doc: (id?: string) => ref(id ?? 'auto') }),
        runTransaction: async (fn: (transaction: { set: (r: unknown, d: Record<string, unknown>) => void }) => Promise<void>) => {
          await fn({ set: (_ref, data) => void written.push(data) });
        },
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await createOrderWithPosition(built, { db: db as any });
      assert.equal(written.length, 2, 'an order and a ticket');
      for (const doc of written) {
        assert.ok(Object.hasOwn(doc, 'issuedInTestMode'));
        assert.equal(doc['issuedInTestMode'], expected);
      }
    });
  });
}

describe('no writer can omit or default the stamp', () => {
  test('the stamp is a required boolean on every writer input (compile-time)', () => {
    // @ts-expect-error issuedInTestMode is required
    const missingComp = (): unknown => buildCompOrderInput({ showId: 's', attendeeName: 'a', attendeeEmail: 'e', ticketType: 'adult', issuedByEmail: 'x', bookingRef: 'b', now: new Date() });
    assert.equal(typeof missingComp, 'function');
  });

  test('the checkout and stand-initiate routes take the stamp from issuedInTestModeFor, with no literal', () => {
    const checkout = readFileSync(path.join(ROOT, 'app/api/tickets/checkout/route.ts'), 'utf8');
    assert.match(checkout, /issuedInTestMode:\s*issuedInTestModeFor\(paymentMode\)/);
    assert.doesNotMatch(checkout, /issuedInTestMode:\s*(true|false)\b/);
    const stand = readFileSync(path.join(ROOT, 'app/api/vendors/stand-payment/initiate/route.ts'), 'utf8');
    assert.match(stand, /const issuedInTestMode = issuedInTestModeFor\(paymentMode\)/);
    assert.doesNotMatch(stand, /issuedInTestMode:\s*(true|false)\b/);
    const comp = readFileSync(path.join(ROOT, 'app/api/admin/tickets/comp/route.ts'), 'utf8');
    assert.match(comp, /issuedInTestMode:\s*issuedInTestModeFor\(paymentMode\)/);
  });
});

describe('a missing or odd stamp is beta, so a live record must carry its stamp (K1-K5)', () => {
  const vectors: Array<[string, unknown, boolean]> = [
    ['K1 false', false, true],
    ['K2 true', true, false],
    ['K3 undefined', undefined, false],
    ['K4 null', null, true],
    ['K5 the string "false"', 'false', true],
  ];
  for (const [label, stamp, holds] of vectors) {
    test(`${label}: holds a seat on live = ${holds}`, () => {
      assert.equal(paymentRecordHoldsSeatIn('live', stamp), holds);
    });
  }
});
