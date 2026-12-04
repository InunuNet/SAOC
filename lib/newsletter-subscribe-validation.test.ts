import assert from 'node:assert/strict';
import test from 'node:test';

import { NEWSLETTER_COPY } from '../components/chrome/newsletter-copy';
import {
  handleNewsletterSubscribe,
  handleNewsletterUnsubscribeByEmail,
  type SubscribeDeps,
  type UnsubscribeByEmailDeps,
} from './newsletter-handler';
import { newsletterEmailProblem } from './newsletter-email-check';
import type { RateLimitAttempt } from './newsletter-rate-limit';

// Brad, 4 Dec 2026: the server refuses a missing topic or email with the same clean sentences the
// browser shows, and echoes nothing the visitor typed.

const KEY = 'newsletter-subscribe:203.0.113.9';
const TYPED = 'typed-secret@example.com';

function makeDeps(): { deps: SubscribeDeps & UnsubscribeByEmailDeps; writes: string[]; logs: string[] } {
  const attempts: RateLimitAttempt[] = [];
  const writes: string[] = [];
  const logs: string[] = [];
  const deps: SubscribeDeps & UnsubscribeByEmailDeps = {
    now: new Date('2026-12-04T10:00:00Z'),
    getPriorAttempts: () => [...attempts],
    recordAttempt: (key, at) => {
      attempts.push({ key, at });
    },
    getSubscriber: async () => null,
    writeSubscriber: async (id) => {
      writes.push(id);
    },
    removeTopicByEmailId: async (id) => {
      writes.push(id);
    },
    generateToken: () => 'a'.repeat(43),
    logError: (message) => {
      logs.push(message);
    },
  };
  return { deps, writes, logs };
}

test('email check: empty, blank and non-string are "required"; a bad shape is "invalid"', () => {
  assert.equal(newsletterEmailProblem(''), 'required');
  assert.equal(newsletterEmailProblem('   '), 'required');
  assert.equal(newsletterEmailProblem(undefined), 'required');
  assert.equal(newsletterEmailProblem('nope'), 'invalid');
  assert.equal(newsletterEmailProblem('a@b'), 'invalid');
  assert.equal(newsletterEmailProblem(' a@b.co '), null);
});

test('subscribe API: an empty topics list is refused with the topic sentence and the topics field', async () => {
  const { deps, writes, logs } = makeDeps();
  const result = await handleNewsletterSubscribe(
    { body: { email: TYPED, source: 'saoc-footer', topics: [] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, { error: 'Please select at least one newsletter topic.', field: 'topics' });
  assert.equal(JSON.stringify(result.body).includes(TYPED), false);
  assert.equal(writes.length, 0);
  assert.equal(logs.length, 0);
});

test('subscribe API: a topics list of only unknown values is refused', async () => {
  const { deps, writes } = makeDeps();
  const result = await handleNewsletterSubscribe(
    { body: { email: TYPED, source: 'nos-footer', topics: ['other'] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(result.status, 400);
  assert.equal(result.body['field'], 'topics');
  assert.equal(writes.length, 0);
});

test('subscribe API: a missing email and a malformed email get their own sentences', async () => {
  const { deps, writes } = makeDeps();
  const missing = await handleNewsletterSubscribe(
    { body: { source: 'saoc-footer', topics: ['saoc'] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body, { error: NEWSLETTER_COPY.emailRequired, field: 'email' });
  const malformed = await handleNewsletterSubscribe(
    { body: { email: 'typed-secret', source: 'saoc-footer', topics: ['saoc'] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.body, { error: NEWSLETTER_COPY.invalidEmail, field: 'email' });
  assert.equal(JSON.stringify(malformed.body).includes('typed-secret'), false);
  assert.equal(writes.length, 0);
});

test('subscribe API: one topic is accepted', async () => {
  const { deps, writes } = makeDeps();
  const result = await handleNewsletterSubscribe(
    { body: { email: TYPED, source: 'saoc-footer', topics: ['nos'] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(result.status, 200);
  assert.equal(writes.length, 1);
});

test('unsubscribe-by-email API: missing and malformed emails get the same two sentences', async () => {
  const { deps, writes } = makeDeps();
  const missing = await handleNewsletterUnsubscribeByEmail(
    { body: { email: '' }, site: 'saoc', rateLimitKey: KEY },
    deps,
  );
  assert.deepEqual(missing.body, { error: 'Please insert your email.', field: 'email' });
  const malformed = await handleNewsletterUnsubscribeByEmail(
    { body: { email: 'nope' }, site: 'saoc', rateLimitKey: KEY },
    deps,
  );
  assert.deepEqual(malformed.body, { error: 'Please insert a valid email address.', field: 'email' });
  assert.equal(writes.length, 0);
});
