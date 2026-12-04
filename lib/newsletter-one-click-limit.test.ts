import assert from 'node:assert/strict';
import test from 'node:test';

import {
  handleNewsletterOneClick,
  NEWSLETTER_UNSUBSCRIBE_RATE_LIMIT_MAX_ATTEMPTS,
  type UnsubscribeDeps,
} from './newsletter-handler';
import type { RateLimitAttempt } from './newsletter-rate-limit';

// round2 BUG 8: mail providers post every recipient's one-click request from shared addresses.

const GOOD_TOKEN = 'a'.repeat(43);
const FORM = 'List-Unsubscribe=One-Click';
const KEY = 'newsletter-unsubscribe:203.0.113.9';

function makeDeps(): { deps: UnsubscribeDeps; unsubscribed: string[] } {
  const attempts: RateLimitAttempt[] = [];
  const unsubscribed: string[] = [];
  const deps: UnsubscribeDeps = {
    now: new Date('2026-12-03T10:00:00Z'),
    getPriorAttempts: () => [...attempts],
    recordAttempt: (key, at) => {
      attempts.push({ key, at });
    },
    findByToken: async () => ({ id: 'sub-1', status: 'subscribed' }),
    markUnsubscribed: async (id) => {
      unsubscribed.push(id);
    },
    logError: () => {},
  };
  return { deps, unsubscribed };
}

test('one-click: a well-formed token still unsubscribes after the per-IP cap is passed', async () => {
  const { deps, unsubscribed } = makeDeps();
  const requests = NEWSLETTER_UNSUBSCRIBE_RATE_LIMIT_MAX_ATTEMPTS + 5;
  for (let i = 0; i < requests; i += 1) {
    const result = await handleNewsletterOneClick(
      { token: GOOD_TOKEN, form: FORM, rateLimitKey: KEY },
      deps,
    );
    assert.equal(result.status, 200, `request ${i + 1}`);
  }
  assert.equal(unsubscribed.length, requests);
});

test('one-click: malformed tokens stay rate limited per IP', async () => {
  const { deps } = makeDeps();
  let last = 0;
  for (let i = 0; i < NEWSLETTER_UNSUBSCRIBE_RATE_LIMIT_MAX_ATTEMPTS + 1; i += 1) {
    const result = await handleNewsletterOneClick(
      { token: 'short', form: FORM, rateLimitKey: KEY },
      deps,
    );
    last = result.status;
  }
  assert.equal(last, 429);
});
