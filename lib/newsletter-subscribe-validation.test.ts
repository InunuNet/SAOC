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
import { normaliseNewsletterEmail } from './newsletter';
import type { RateLimitAttempt } from './newsletter-rate-limit';

// Brad, 4 Dec 2026: the server refuses a missing topic or email with the same clean sentences the
// browser shows, and echoes nothing the visitor typed.

const KEY = 'newsletter-subscribe:203.0.113.9';
const TYPED = 'typed-secret@example.com';

const stored: unknown[] = [];

function makeDeps(): { deps: SubscribeDeps & UnsubscribeByEmailDeps; writes: string[]; logs: string[] } {
  stored.length = 0;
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
    writeSubscriber: async (id, doc) => {
      writes.push(id);
      stored.push(doc.topics);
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

const PARITY_INPUTS: string[] = [
  '+tag@example.com',
  '-tag@example.com',
  '=tag@example.com',
  'a,b@example.com',
  'a;b@example.com',
  'a<b>@example.com',
  '"a"@example.com',
  `${'a'.repeat(243)}@example.com`,
  'a@b.co',
  ' a@b.co ',
  'first.last@sub.example.co.za',
  'a b@example.com',
  'a@@example.com',
  'nope',
  '',
  '   ',
];

test('email parity: the browser check accepts exactly what the server accepts', () => {
  assert.equal(PARITY_INPUTS[7].length, 255);
  for (const input of PARITY_INPUTS) {
    const clientAccepts = newsletterEmailProblem(input) === null;
    const serverAccepts = normaliseNewsletterEmail(input) !== null;
    assert.equal(clientAccepts, serverAccepts, `client and server disagree on ${JSON.stringify(input)}`);
  }
  assert.equal(newsletterEmailProblem('a@b.co'), null);
  assert.equal(newsletterEmailProblem(' a@b.co '), null);
  assert.equal(newsletterEmailProblem('first.last@sub.example.co.za'), null);
});

test('email parity: only empty or blank input says "required"; every other refusal is "invalid"', () => {
  assert.equal(newsletterEmailProblem(''), 'required');
  assert.equal(newsletterEmailProblem('   '), 'required');
  for (const input of PARITY_INPUTS.slice(0, 8)) assert.equal(newsletterEmailProblem(input), 'invalid');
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

// `undefined` here means the key is omitted from the body altogether.
const TOPIC_CASES: Array<{ name: string; topics: unknown; stores: string[] | null }> = [
  { name: 'omitted key', topics: undefined, stores: null },
  { name: 'null', topics: null, stores: null },
  { name: 'a string', topics: 'saoc', stores: null },
  { name: 'a number', topics: 1, stores: null },
  { name: 'empty list', topics: [], stores: null },
  { name: 'unknown only', topics: ['unknown'], stores: null },
  { name: 'saoc', topics: ['saoc'], stores: ['saoc'] },
  { name: 'nos', topics: ['nos'], stores: ['nos'] },
  { name: 'both', topics: ['saoc', 'nos'], stores: ['saoc', 'nos'] },
  { name: 'duplicate entry', topics: ['nos', 'nos'], stores: ['nos'] },
];

test('subscribe API: stored topics equal exactly what the visitor ticked, never a default', async () => {
  for (const source of ['saoc-footer', 'nos-footer']) {
    for (const { name, topics, stores } of TOPIC_CASES) {
      const { deps, writes } = makeDeps();
      const body: Record<string, unknown> = { email: TYPED, source };
      if (topics !== undefined) body['topics'] = topics;
      const result = await handleNewsletterSubscribe({ body, rateLimitKey: KEY }, deps);
      const label = `${source} / ${name}`;
      if (stores === null) {
        assert.equal(result.status, 400, label);
        assert.deepEqual(
          result.body,
          { error: 'Please select at least one newsletter topic.', field: 'topics' },
          label,
        );
        assert.equal(writes.length, 0, label);
      } else {
        assert.equal(result.status, 200, label);
        assert.deepEqual(stored[0], stores, label);
      }
    }
  }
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
