/**
 * F12 round 2 (cross-model QA): the real claim transaction re-reads the order and tickets through
 * tx.get, and a thrown non-Error never reaches a log line or an audit outcome as its type.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { claimWithDb, recordAuditOutcome } from './ticket-resend-store';
import type { ConfirmationSendInput, ResendDeps } from './ticket-resend';
import { resendFingerprint, runResend } from './ticket-resend';

const NOW_MS = Date.UTC(2027, 0, 10, 12, 0, 0);
const KEY = 'abcdefghijklmnop';
const ORDER_ID = 'order-1';
const STALE_ADDRESS = 'old.buyer@example.invalid';
const FRESH_ADDRESS = 'new.buyer@example.invalid';
const THROWN_STRING = 'buyer@example.invalid';
const ACTOR = { uid: 'uid-test', email: 'staff@example.invalid' };

interface FakeWrite {
  kind: 'set' | 'update';
  data: Record<string, unknown>;
}

interface FakeTarget {
  path?: string;
  query?: string;
}

function ticketDoc(bookingRef: string) {
  return {
    id: bookingRef,
    data: () => ({ bookingRef, status: 'paid', attendeeName: 'Test', ticketType: 'Day', chosenDay: null }),
  };
}

/** A Firestore-shaped fake: paths for refs, a tagged query for tickets, a transaction that records. */
function fakeDb(orderData: Record<string, unknown>, ticketRefs: string[]) {
  const writes: FakeWrite[] = [];
  const reads: string[] = [];
  const ref = (path: string) => ({
    path,
    collection: (name: string) => ({ doc: (id: string) => ref(`${path}/${name}/${id}`) }),
  });
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => ref(`${name}/${id}`),
      where: () => ({ query: name }),
    }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const tx = {
        get: async (target: FakeTarget) => {
          reads.push(target.path ?? `query:${target.query}`);
          if (target.query === 'tickets') return { docs: ticketRefs.map(ticketDoc) };
          if (target.path === `orders/${ORDER_ID}`) return { exists: true, data: () => orderData };
          return { exists: false, data: () => ({}) };
        },
        set: (_ref: unknown, data: Record<string, unknown>) => writes.push({ kind: 'set', data }),
        update: (_ref: unknown, data: Record<string, unknown>) => writes.push({ kind: 'update', data }),
      };
      return fn(tx);
    },
  };
  // The fake implements only the Firestore surface the store touches.
  return { db: db as unknown as FirebaseFirestore.Firestore, writes, reads };
}

function orderOf(buyerEmail: string): Record<string, unknown> {
  return {
    status: 'paid',
    issuedInTestMode: true,
    buyerEmail,
    buyerName: 'Test Buyer',
    amount: 100,
    m_payment_id: 'REF-1',
  };
}

function claimInput(expectedFingerprint?: string) {
  return {
    orderId: ORDER_ID,
    key: KEY,
    actor: ACTOR,
    env: 'beta' as const,
    nowMs: NOW_MS,
    confirmSent: false,
    ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
  };
}

test('the claim transaction re-reads the order and tickets: a changed order is refused', async () => {
  const { db, writes, reads } = fakeDb(orderOf(FRESH_ADDRESS), ['T-1']);
  const confirmed = resendFingerprint(STALE_ADDRESS, ['T-1', 'T-2']);
  const verdict = await claimWithDb(db, claimInput(confirmed));
  assert.equal(verdict.kind, 'changed');
  assert.equal(writes.length, 0);
  assert.ok(reads.includes(`orders/${ORDER_ID}`));
  assert.ok(reads.includes('query:tickets'));
});

test('the claim transaction sends the fresh address, tickets and count, and audits them', async () => {
  const { db, writes } = fakeDb(orderOf(FRESH_ADDRESS), ['T-1']);
  const verdict = await claimWithDb(db, claimInput());
  assert.equal(verdict.kind, 'claimed');
  if (verdict.kind !== 'claimed') return;
  assert.equal(verdict.ticketCount, 1);
  assert.equal(verdict.sendInput.buyerEmail, FRESH_ADDRESS);
  assert.deepEqual(verdict.sendInput.positions.map((p) => p.bookingRef), ['T-1']);
  const audit = writes.find((w) => w.kind === 'set');
  assert.equal(audit?.data['ticketCount'], 1);
  assert.equal(audit?.data['recipientMasked'], 'n***@example.invalid');
});

test('the claim transaction accepts the fingerprint of the fresh read', async () => {
  const { db } = fakeDb(orderOf(FRESH_ADDRESS), ['T-2', 'T-1']);
  const verdict = await claimWithDb(db, claimInput(resendFingerprint(FRESH_ADDRESS, ['T-1', 'T-2'])));
  assert.equal(verdict.kind, 'claimed');
});

test('a thrown string at the audit write logs unknown, never the string or "string"', async () => {
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    const failing = {
      collection: () => ({
        doc: () => ({
          collection: () => ({
            doc: () => ({
              update: async () => {
                throw THROWN_STRING;
              },
            }),
          }),
        }),
      }),
    };
    // The fake covers only orders/{id}/resends/{hash}.update, the one call recordAuditOutcome makes.
    await recordAuditOutcome(failing as unknown as FirebaseFirestore.Firestore, {
      orderId: ORDER_ID,
      key: KEY,
      outcome: 'failed',
      errorType: 'unknown',
    });
  } finally {
    console.error = original;
  }
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0]?.[1], { errorType: 'unknown' });
  assert.equal(JSON.stringify(logged).includes(THROWN_STRING), false);
});

test('a thrown string from the send records the outcome with errorType unknown', async () => {
  const finished: Array<{ errorType: string | null }> = [];
  const sendInput: ConfirmationSendInput = {
    orderId: ORDER_ID,
    buyerEmail: FRESH_ADDRESS,
    buyerName: 'Test Buyer',
    recoveryToken: null,
    positions: [{ bookingRef: 'T-1', attendeeName: 'Test', ticketType: 'Day' }],
  };
  const deps: ResendDeps = {
    loadOrder: async () => ({
      orderId: ORDER_ID,
      sendInput,
      facts: {
        status: 'paid',
        realness: 'test',
        buyerEmail: FRESH_ADDRESS,
        receiptStatus: null,
        ticketCount: 1,
        claimCount: 0,
        lastClaimAtMs: null,
      },
    }),
    findReplay: async () => null,
    claim: async () => ({
      kind: 'claimed',
      ticketCount: 1,
      recipientMasked: 'n***@example.invalid',
      sendInput,
    }),
    send: async () => {
      throw THROWN_STRING;
    },
    finish: async (input) => {
      finished.push({ errorType: input.errorType });
    },
  };
  const result = await runResend(
    {
      bookingRef: 'T-1',
      idempotencyKey: KEY,
      confirmSent: false,
      env: 'beta',
      nowMs: NOW_MS,
      actor: ACTOR,
    },
    deps
  );
  assert.equal(result.status, 502);
  assert.deepEqual(finished, [{ errorType: 'unknown' }]);
});
