/**
 * The void control's request logic: the outcome that decides whether the control shows Voided
 * (and offers no action) or keeps the action available. Run: pnpm exec tsx --test lib/ticket-void-request.test.ts
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createSingleFlight, requestVoid, type VoidFetcher } from './ticket-void-request';

function answer(status: number, body: unknown): VoidFetcher {
  return async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });
}

describe('requestVoid', () => {
  test('200 is voided without any refresh involved', async () => {
    assert.equal(await requestVoid(answer(200, { success: true, alreadyVoided: false }), 'REF', 'r'), 'voided');
  });

  test('200 alreadyVoided and a 409 already-voided are both already-voided', async () => {
    assert.equal(await requestVoid(answer(200, { success: true, alreadyVoided: true }), 'REF', ''), 'already-voided');
    assert.equal(await requestVoid(answer(409, { code: 'already-voided' }), 'REF', ''), 'already-voided');
  });

  test('every other answer keeps the action available', async () => {
    assert.equal(await requestVoid(answer(404, { error: 'Ticket not found' }), 'REF', ''), 'failed');
    assert.equal(await requestVoid(answer(409, { code: 'not-voidable' }), 'REF', ''), 'failed');
    assert.equal(await requestVoid(answer(500, { error: 'x' }), 'REF', ''), 'failed');
    assert.equal(await requestVoid(async () => { throw new Error('offline'); }, 'REF', ''), 'failed');
    const unreadable: VoidFetcher = async () => ({ ok: false, status: 409, json: async () => { throw new Error('no body'); } });
    assert.equal(await requestVoid(unreadable, 'REF', ''), 'failed');
  });

  test('the request posts the reference and reason as JSON to the void route', async () => {
    const seen: { url: string; body: string }[] = [];
    await requestVoid(async (url, init) => { seen.push({ url, body: init.body }); return { ok: true, status: 200, json: async () => ({}) }; }, 'REF', 'why');
    assert.deepEqual(seen, [{ url: '/api/admin/tickets/void', body: JSON.stringify({ bookingRef: 'REF', reason: 'why' }) }]);
  });
});

describe('createSingleFlight', () => {
  test('a double submit sends one request; the second call is dropped', async () => {
    let sent = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetcher: VoidFetcher = async () => { sent += 1; await gate; return { ok: true, status: 200, json: async () => ({}) }; };
    const run = createSingleFlight();
    const first = run(() => requestVoid(fetcher, 'REF', ''));
    const second = run(() => requestVoid(fetcher, 'REF', ''));
    assert.equal(await second, null);
    release();
    assert.equal(await first, 'voided');
    assert.equal(sent, 1);
  });

  test('after a failure the next attempt is allowed again', async () => {
    const run = createSingleFlight();
    assert.equal(await run(() => requestVoid(answer(500, {}), 'REF', '')), 'failed');
    assert.equal(await run(() => requestVoid(answer(200, {}), 'REF', '')), 'voided');
  });
});
