import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deriveTicketDisplayStatus,
  EXPIRED_LABEL,
  NOT_PAID_LABEL,
  NOT_PAID_STATE,
} from './admin-ticket-status';

const EXPIRES_AT_MS = Date.parse('2026-12-05T12:02:54Z');
const BEFORE_EXPIRY_MS = EXPIRES_AT_MS - 1000;
const AFTER_EXPIRY_MS = EXPIRES_AT_MS + 1000;

test('reserved with a cancelled verdict is Not paid with the reason, even before expiry', () => {
  for (const nowMs of [BEFORE_EXPIRY_MS, AFTER_EXPIRY_MS]) {
    const result = deriveTicketDisplayStatus(
      { status: 'reserved', gatewayReportedStatus: 'cancelled', gateway: 'ozow', expiresAtMs: EXPIRES_AT_MS },
      nowMs,
    );
    assert.deepEqual(result, {
      state: NOT_PAID_STATE,
      label: NOT_PAID_LABEL,
      reason: 'Cancelled at Ozow',
    });
  }
});

test('failed and abandoned verdicts are also Not paid', () => {
  for (const [verdict, reason] of [
    ['failed', 'Failed at Ozow'],
    ['abandoned', 'Abandoned at Ozow'],
  ]) {
    const result = deriveTicketDisplayStatus(
      { status: 'reserved', gatewayReportedStatus: verdict, gateway: 'ozow', expiresAtMs: EXPIRES_AT_MS },
      BEFORE_EXPIRY_MS,
    );
    assert.equal(result.state, NOT_PAID_STATE);
    assert.equal(result.reason, reason);
  }
});

test('reserved, no verdict, past expiry is Expired (not paid)', () => {
  const result = deriveTicketDisplayStatus(
    { status: 'reserved', gatewayReportedStatus: null, expiresAtMs: EXPIRES_AT_MS },
    AFTER_EXPIRY_MS,
  );
  assert.deepEqual(result, { state: NOT_PAID_STATE, label: EXPIRED_LABEL, reason: null });
});

test('reserved exactly at expiry is expired (matches seat count: live only while expiry is later)', () => {
  const result = deriveTicketDisplayStatus({ status: 'reserved', expiresAtMs: EXPIRES_AT_MS }, EXPIRES_AT_MS);
  assert.equal(result.label, EXPIRED_LABEL);
});

test('reserved, no verdict, before expiry stays Reserved', () => {
  const result = deriveTicketDisplayStatus(
    { status: 'reserved', gatewayReportedStatus: null, expiresAtMs: EXPIRES_AT_MS },
    BEFORE_EXPIRY_MS,
  );
  assert.equal(result.state, 'reserved');
  assert.equal(result.reason, null);
});

test('reserved with no stored expiry and no verdict stays Reserved', () => {
  assert.equal(deriveTicketDisplayStatus({ status: 'reserved' }, AFTER_EXPIRY_MS).state, 'reserved');
});

test('paid, checked-in and cancelled are unchanged whatever the order says', () => {
  for (const status of ['paid', 'checked-in', 'cancelled']) {
    const result = deriveTicketDisplayStatus(
      { status, gatewayReportedStatus: 'cancelled', gateway: 'ozow', expiresAtMs: EXPIRES_AT_MS },
      AFTER_EXPIRY_MS,
    );
    assert.deepEqual(result, { state: status, label: status, reason: null });
  }
});
