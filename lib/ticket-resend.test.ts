/**
 * F12 round 1 (cross-model QA): the email is built from the order read inside the claim, and the
 * confirm step's address and tickets are re-checked there; an error log never echoes a name.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import type { ClaimVerdict, ConfirmationSendInput, ResendDeps, ResendFacts } from './ticket-resend';
import {
  judgeClaim,
  parseResendRequest,
  resendFingerprint,
  runResend,
} from './ticket-resend';
import { builtInErrorLabel } from './safe-log';

const NOW_MS = Date.UTC(2027, 0, 10, 12, 0, 0);
const KEY = 'abcdefghijklmnop';
const ACTOR = { uid: 'uid-test', email: 'staff@example.invalid' };
const OLD_ADDRESS = 'old.buyer@example.invalid';
const NEW_ADDRESS = 'new.buyer@example.invalid';

function factsOf(buyerEmail: string, ticketCount: number): ResendFacts {
  return {
    status: 'paid',
    realness: 'test',
    buyerEmail,
    receiptStatus: null,
    ticketCount,
    claimCount: 0,
    lastClaimAtMs: null,
  };
}

function sendInputOf(buyerEmail: string, refs: string[]): ConfirmationSendInput {
  return {
    orderId: 'order-1',
    buyerEmail,
    buyerName: 'Test Buyer',
    recoveryToken: null,
    positions: refs.map((bookingRef) => ({ bookingRef, attendeeName: 'Test', ticketType: 'Day' })),
  };
}

function freshOf(buyerEmail: string, refs: string[]) {
  return {
    facts: factsOf(buyerEmail, refs.length),
    fingerprint: resendFingerprint(buyerEmail, refs),
    sendInput: sendInputOf(buyerEmail, refs),
  };
}

/** Deps whose loadOrder reads the stale order and whose claim judges the fresh one, as the store does. */
function depsFor(stale: ReturnType<typeof freshOf>, fresh: ReturnType<typeof freshOf>) {
  const sent: ConfirmationSendInput[] = [];
  const deps: ResendDeps = {
    loadOrder: async () => ({ orderId: 'order-1', facts: stale.facts, sendInput: stale.sendInput }),
    findReplay: async () => null,
    claim: async (input): Promise<ClaimVerdict> => judgeClaim(fresh, input),
    send: async (input) => {
      sent.push(input);
    },
    finish: async () => undefined,
  };
  return { deps, sent };
}

function runInput(expectedFingerprint?: string) {
  return {
    bookingRef: 'SAOC-TEST-0001',
    idempotencyKey: KEY,
    confirmSent: false,
    env: 'beta' as const,
    nowMs: NOW_MS,
    actor: ACTOR,
    ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
  };
}

test('the address changed before the claim: refused when the admin confirmed the old one', async () => {
  const stale = freshOf(OLD_ADDRESS, ['T-1']);
  const { deps, sent } = depsFor(stale, freshOf(NEW_ADDRESS, ['T-1']));
  const result = await runResend(runInput(stale.fingerprint), deps);
  assert.equal(result.status, 409);
  assert.deepEqual(result.body, { code: 'order-changed' });
  assert.equal(sent.length, 0);
});

test('the address changed before the claim: with no fingerprint the mail goes to the fresh address only', async () => {
  const { deps, sent } = depsFor(freshOf(OLD_ADDRESS, ['T-1']), freshOf(NEW_ADDRESS, ['T-1']));
  const result = await runResend(runInput(), deps);
  assert.equal(result.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.buyerEmail, NEW_ADDRESS);
});

test('a ticket voided before the claim: refused against the old fingerprint', async () => {
  const stale = freshOf(OLD_ADDRESS, ['T-1', 'T-2']);
  const { deps, sent } = depsFor(stale, freshOf(OLD_ADDRESS, ['T-1']));
  const result = await runResend(runInput(stale.fingerprint), deps);
  assert.deepEqual(result.body, { code: 'order-changed' });
  assert.equal(sent.length, 0);
});

test('a ticket voided before the claim: the count and positions come from the fresh read', async () => {
  const { deps, sent } = depsFor(freshOf(OLD_ADDRESS, ['T-1', 'T-2']), freshOf(OLD_ADDRESS, ['T-1']));
  const result = await runResend(runInput(), deps);
  assert.equal(result.status, 200);
  assert.deepEqual(sent[0]?.positions.map((p) => p.bookingRef), ['T-1']);
  const verdict = judgeClaim(freshOf(OLD_ADDRESS, ['T-1']), runInput());
  assert.equal(verdict.kind === 'claimed' ? verdict.ticketCount : -1, 1);
});

test('an unchanged order with the confirmed fingerprint is claimed and sent', async () => {
  const same = freshOf(OLD_ADDRESS, ['T-2', 'T-1']);
  const { deps, sent } = depsFor(same, freshOf(OLD_ADDRESS, ['T-1', 'T-2']));
  const result = await runResend(runInput(same.fingerprint), deps);
  assert.equal(result.status, 200);
  assert.equal(sent.length, 1);
});

test('the request accepts a 64-hex fingerprint and refuses anything else', () => {
  const good = parseResendRequest({ bookingRef: 'X', idempotencyKey: KEY, expectedFingerprint: 'a'.repeat(64) });
  assert.equal(good.ok, true);
  assert.equal(parseResendRequest({ bookingRef: 'X', idempotencyKey: KEY, expectedFingerprint: 'nope' }).ok, false);
  const bare = parseResendRequest({ bookingRef: 'X', idempotencyKey: KEY });
  assert.equal(bare.ok && 'expectedFingerprint' in bare.request, false);
});

test('an error named like an email logs as unknown; a built-in name is kept', () => {
  const hostile = new Error('boom');
  hostile.name = 'buyer@example.invalid';
  assert.equal(builtInErrorLabel(hostile), 'unknown');
  assert.equal(builtInErrorLabel('buyer@example.invalid'), 'unknown');
  assert.equal(builtInErrorLabel(new TypeError('x')), 'TypeError');
  assert.equal(builtInErrorLabel(new RangeError('x')), 'RangeError');
});
