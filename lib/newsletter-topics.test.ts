import assert from 'node:assert/strict';
import test from 'node:test';

import { handleNewsletterSubscribe, type SubscribeDeps } from './newsletter-handler';
import type { RateLimitAttempt } from './newsletter-rate-limit';
import { toggleTopicKeepingOne } from './newsletter-topics';

// Brad, 4 Dec 2026: a subscriber always holds at least one topic.

test('untick one of two: the other stays ticked', () => {
  assert.deepEqual(toggleTopicKeepingOne(['saoc', 'nos'], 'saoc', false), ['nos']);
  assert.deepEqual(toggleTopicKeepingOne(['saoc', 'nos'], 'nos', false), ['saoc']);
});

test('untick the only ticked topic: the other topic is ticked instead', () => {
  assert.deepEqual(toggleTopicKeepingOne(['saoc'], 'saoc', false), ['nos']);
  assert.deepEqual(toggleTopicKeepingOne(['nos'], 'nos', false), ['saoc']);
});

test('ticking a second topic allows both', () => {
  assert.deepEqual(toggleTopicKeepingOne(['saoc'], 'nos', true), ['saoc', 'nos']);
  assert.deepEqual(toggleTopicKeepingOne(['nos'], 'saoc', true), ['saoc', 'nos']);
});

const KEY = 'newsletter-subscribe:203.0.113.9';

function makeDeps(): { deps: SubscribeDeps; writes: string[]; logs: string[] } {
  const attempts: RateLimitAttempt[] = [];
  const writes: string[] = [];
  const logs: string[] = [];
  const deps: SubscribeDeps = {
    now: new Date('2026-12-04T10:00:00Z'),
    getPriorAttempts: () => [...attempts],
    recordAttempt: (key, at) => {
      attempts.push({ key, at });
    },
    getSubscriber: async () => null,
    writeSubscriber: async (id) => {
      writes.push(id);
    },
    generateToken: () => 'a'.repeat(43),
    logError: (message) => {
      logs.push(message);
    },
  };
  return { deps, writes, logs };
}

test('subscribe API: an empty topics list is refused with the topics field error', async () => {
  const { deps, writes, logs } = makeDeps();
  const result = await handleNewsletterSubscribe(
    { body: { email: 'visitor@example.com', source: 'saoc-footer', topics: [] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(result.status, 400);
  assert.deepEqual(Object.keys(result.body).sort(), ['error', 'field']);
  assert.equal(result.body['field'], 'topics');
  assert.equal(JSON.stringify(result.body).includes('visitor@example.com'), false);
  assert.equal(writes.length, 0);
  assert.equal(logs.length, 0);
});

test('subscribe API: a topics list of only unknown values is refused', async () => {
  const { deps, writes } = makeDeps();
  const result = await handleNewsletterSubscribe(
    { body: { email: 'visitor@example.com', source: 'nos-footer', topics: ['other'] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(result.status, 400);
  assert.equal(result.body['field'], 'topics');
  assert.equal(writes.length, 0);
});

test('subscribe API: one topic is accepted', async () => {
  const { deps, writes } = makeDeps();
  const result = await handleNewsletterSubscribe(
    { body: { email: 'visitor@example.com', source: 'saoc-footer', topics: ['nos'] }, rateLimitKey: KEY },
    deps,
  );
  assert.equal(result.status, 200);
  assert.equal(writes.length, 1);
});
