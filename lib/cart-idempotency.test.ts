import assert from 'node:assert/strict';
import test from 'node:test';

import { attemptAfterResponse, resolveIdempotencyKey } from './cart';

const ATTEMPT = { key: 'key-1', payload: '{"order":1}' };

test('an expired-reservation 409 forgets the key, so the next press mints a fresh one', () => {
  const next = attemptAfterResponse(ATTEMPT, 409, { reservationExpired: true });
  assert.equal(next, null);
  assert.notEqual(resolveIdempotencyKey(next, ATTEMPT.payload, () => 'key-2'), ATTEMPT.key);
});

test('regression: other answers keep the attempt, so the same payload replays with the same key', () => {
  for (const [status, body] of [
    [200, {}],
    [409, {}],
    [409, { reservationExpired: false }],
    [500, { reservationExpired: true }],
  ] as const) {
    const next = attemptAfterResponse(ATTEMPT, status, body);
    assert.deepEqual(next, ATTEMPT);
    assert.equal(resolveIdempotencyKey(next, ATTEMPT.payload, () => 'key-2'), ATTEMPT.key);
  }
});
