import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { FieldValue } from 'firebase-admin/firestore';

import { decideTicketVoid, parseVoidRequest, VOID_REASON_MAX_LENGTH, type VoidRequest } from './ticket-void';
import { NATIONAL_SHOW_ID } from './tickets-constants';

const NOW = new Date('2027-09-24T08:00:00Z');
const ACTOR = { uid: 'manager-uid', email: 'manager@example.test' };
const REQUEST = { bookingRef: 'SAOC-2027-ABCDEFGHJKMN', reason: 'Refunded in the portal' };

function ticket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bookingRef: REQUEST.bookingRef,
    showId: NATIONAL_SHOW_ID,
    status: 'paid',
    orderId: 'order-1',
    ...overrides,
  };
}

function decide(data: Record<string, unknown> | null, request: VoidRequest = REQUEST) {
  return decideTicketVoid({ ticketId: 't1', data, request, actor: ACTOR, now: NOW });
}

function read(relative: string): string {
  return readFileSync(path.join(process.cwd(), relative), 'utf8');
}

test('V2: a paid ticket gets voidedAt, voidedByUid, voidReason and doorUpdatedAt, never a status change', () => {
  const decision = decide(ticket());
  assert.equal(decision.kind, 'apply');
  if (decision.kind !== 'apply') return;
  assert.deepEqual(Object.keys(decision.update).sort(), ['doorUpdatedAt', 'voidReason', 'voidedAt', 'voidedByUid']);
  assert.equal(decision.update.voidedByUid, 'manager-uid');
  assert.equal(decision.update.voidReason, 'Refunded in the portal');
  assert.equal(decision.update.voidedAt.toMillis(), NOW.getTime());
  assert.ok(decision.update.doorUpdatedAt.isEqual(FieldValue.serverTimestamp()), 'doorUpdatedAt is a server timestamp');
  assert.equal('status' in decision.update, false);
});

test('the audit record names the acting account and time, with no undefined own-property', () => {
  const decision = decide(ticket({ orderId: undefined }), { ...REQUEST, reason: null });
  assert.equal(decision.kind, 'apply');
  if (decision.kind !== 'apply') return;
  for (const record of [decision.update, decision.audit]) {
    for (const [key, value] of Object.entries(record)) assert.notEqual(value, undefined, key);
  }
  assert.equal(decision.audit.voidedByUid, 'manager-uid');
  assert.equal(decision.audit.voidedByEmail, 'manager@example.test');
  assert.equal(decision.audit.orderId, null);
  assert.equal(decision.audit.reason, null);
  assert.equal(decision.audit.voidedAt.toMillis(), NOW.getTime());
});

test('a checked-in, refunded or cancelled ticket can be voided', () => {
  for (const status of ['checked-in', 'refunded', 'cancelled']) {
    assert.equal(decide(ticket({ status })).kind, 'apply', status);
  }
});

test('idempotent: an already voided ticket writes nothing and keeps the first void', () => {
  const decision = decide(ticket({ voidedAt: { seconds: 1 } }));
  assert.equal(decision.kind, 'already-voided');
});

test('a missing ticket and another show give the same not-found answer', () => {
  assert.equal(decide(null).kind, 'not-found');
  assert.equal(decide(ticket({ showId: 'some-other-show' })).kind, 'not-found');
});

test('a reserved (never paid) ticket cannot be voided', () => {
  assert.equal(decide(ticket({ status: 'reserved' })).kind, 'not-voidable');
});

test('parseVoidRequest rejects bad bodies and normalises the reference', () => {
  assert.equal(parseVoidRequest({}).ok, false);
  assert.equal(parseVoidRequest({ bookingRef: 42 }).ok, false);
  assert.equal(parseVoidRequest({ bookingRef: '   ' }).ok, false);
  assert.equal(parseVoidRequest({ bookingRef: 'x'.repeat(41) }).ok, false);
  assert.equal(parseVoidRequest({ bookingRef: 'SAOC-2027-ABCDEFGHJKMN', reason: 5 }).ok, false);
  assert.equal(
    parseVoidRequest({ bookingRef: 'SAOC-2027-ABCDEFGHJKMN', reason: 'x'.repeat(VOID_REASON_MAX_LENGTH + 1) }).ok,
    false
  );
  const ok = parseVoidRequest({ bookingRef: ' saoc-2027-abcdefghjkmn ', reason: '  ' });
  assert.deepEqual(ok, { ok: true, request: { bookingRef: 'SAOC-2027-ABCDEFGHJKMN', reason: null } });
});

test('V1 wiring: the route guards cross-site, session, then the strict issue-refund capability, in that order', () => {
  const source = read('app/api/admin/tickets/void/route.ts');
  const order = [
    'refuseCrossSiteAdminRequest(request)',
    'await getAdminSession()',
    "strictCapabilityAllowed(session.decodedToken, 'issue-refund')",
    'await readAdminJsonObject(request)',
    'voidTicketByBookingRef(',
  ].map((needle) => source.indexOf(needle));
  assert.ok(order.every((index) => index >= 0), 'every step present');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'steps are in order');
  assert.equal(/payfast|ozow|refund\(/i.test(source.replace(/issue-refund/g, '')), false, 'no payment provider call');
});

test('V3 wiring: the door refuses a voided ticket with code void after test_ticket and before the day rules', () => {
  const source = read('lib/checkin.ts');
  const testTicket = source.indexOf("refuse('test_ticket')");
  const voided = source.indexOf("refuse('void')");
  const dayRules = source.indexOf('decideDayAdmission({');
  assert.ok(testTicket > 0 && voided > testTicket && dayRules > voided);
  assert.match(source, /void: \{ httpStatus: 403, error: 'This ticket was refunded and is no longer valid\.' \}/);
  assert.match(read('app/api/admin/checkin/route.ts'), /void: 'void'/);
});

test('V4 wiring: the manifest field the F4 phone list reads is voidedAt, which the void write sets', () => {
  const source = read('lib/ticket-void.ts');
  assert.match(source, /voidedAt: at/);
  assert.match(source, /doorUpdatedAt: FieldValue\.serverTimestamp\(\)/);
  assert.match(source, /transaction\.update\(doc\.ref, \{ \.\.\.decision\.update \}\)/);
});
