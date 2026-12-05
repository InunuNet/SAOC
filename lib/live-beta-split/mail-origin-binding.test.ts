/**
 * Split F5: the property the mail-origin binding exists for. A mail's origins are those of the
 * environment that sent it, bound for exactly the render of that mail, and never leak to another
 * send, another render in the same async chain, or a render that has no binding at all.
 *
 * Every row goes through the REAL sendEmail in lib/email.ts. Only the provider is stubbed: the
 * Resend client's `post` is replaced (so nothing leaves the process), `fetch` is made to throw as a
 * backstop, and the html and text the provider would have been handed are captured.
 */
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import test, { after, before, type TestContext } from 'node:test';

import { createElement, type ComponentProps, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Resend } from 'resend';

import EmailShell from '@/emails/_shared/EmailShell';
import { runWithOrigins, useEmailOrigins } from '@/emails/_shared/email-origins';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import type { DeployEnv } from '@/lib/deploy-env';
import { renderWithMailOrigins, sendEmail, type SendEmailInput } from '@/lib/email';
import { mailOriginsFor } from '@/lib/mail-origins';
import { withTestSubjectPrefix } from '@/lib/mail-test-marker';
import { MailRefusedError, type MailBudgetStore } from '@/lib/mail-budget';
import { sendReconciliationAlert, type StrandedOrder } from '@/lib/reconciliation';

// Aliased so the hook rule does not read a plain callback as a component calling a hook.
const readOrigins = useEmailOrigins;

type MailEnv = 'live' | 'beta';

const SAOC_HOST = /(?<![@\w.-])((?:[a-z0-9-]+\.)*saoc\.co\.za)\b/gi;
const DUMMY_PROVIDER_KEY = 're_dummy_key_for_stubbed_provider';
// Asserted because children is a required prop, and it is passed as the createElement argument (react/no-children-prop forbids a props field).
const SHELL_PROPS = { family: 'A', preview: 'x' } as ComponentProps<typeof EmailShell>;

let previousKey: string | undefined;

before(() => {
  previousKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = DUMMY_PROVIDER_KEY;
});

after(() => {
  if (previousKey === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = previousKey;
});

// --- provider stub -------------------------------------------------------------------------

interface ProviderCall {
  subject: string;
  html: string;
  text: string;
}

function readProviderBody(entity: unknown): ProviderCall {
  if (typeof entity !== 'object' || entity === null) throw new Error('provider body is not an object');
  if (!('subject' in entity) || !('html' in entity) || !('text' in entity)) {
    throw new Error('provider body lacks subject, html or text');
  }
  const { subject, html, text } = entity;
  if (typeof subject !== 'string' || typeof html !== 'string' || typeof text !== 'string') {
    throw new Error('provider body fields are not strings');
  }
  return { subject, html, text };
}

/** Replaces the provider call for one test and returns what it was handed. Restored by node:test. */
function stubProvider(t: TestContext): ProviderCall[] {
  const calls: ProviderCall[] = [];
  t.mock.method(Resend.prototype, 'post', async (_path: string, entity?: unknown) => {
    calls.push(readProviderBody(entity));
    return { data: { id: 'stubbed' }, error: null, headers: null };
  });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('a real network call was attempted');
  });
  return calls;
}

function callFor(calls: ProviderCall[], subject: string): ProviderCall {
  // Beta mail carries the test-mail subject prefix (lib/mail-test-marker.ts).
  const found = calls.filter(
    (call) => call.subject === subject || call.subject === withTestSubjectPrefix(subject),
  );
  assert.equal(found.length, 1, `expected exactly one provider call for "${subject}", got ${found.length}`);
  return found[0];
}

// --- budget store (beta is capped; a granting store keeps Firestore out of it) -------------

interface CountingStore extends MailBudgetStore {
  consumed: number;
}

function grantingStore(delayMs = 0): CountingStore {
  const store: CountingStore = {
    consumed: 0,
    async consume(_dayKey, allowed) {
      store.consumed += 1;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return allowed(0);
    },
  };
  return store;
}

// --- templates -----------------------------------------------------------------------------

/** Prints both origins as visible text, so they reach the html and the plain-text render. */
function OriginsText(): ReactElement {
  const origins = useEmailOrigins();
  return createElement('p', null, `${origins.saoc} ${origins.nos}`);
}

function probe(): ReactElement {
  return createElement(EmailShell, SHELL_PROPS, createElement(OriginsText));
}

function input(env: DeployEnv, subject: string, react: ReactElement = probe()): SendEmailInput {
  return { to: 'someone@example.test', subject, react, from: 'SAOC <noreply@example.test>', env };
}

function hostsIn(text: string): string[] {
  return [...text.matchAll(SAOC_HOST)].map((match) => match[1].toLowerCase());
}

function originHosts(env: MailEnv): string[] {
  const origins = mailOriginsFor(env);
  return [new URL(origins.saoc).host, new URL(origins.nos).host];
}

/** html and text name the sending environment's hosts, both of them, and no other SAOC host. */
function assertOnlyEnv(call: ProviderCall, env: MailEnv, label: string): void {
  const own = originHosts(env);
  for (const [part, body] of [['html', call.html], ['text', call.text]] as const) {
    const hosts = hostsIn(body);
    for (const host of own) assert.ok(hosts.includes(host), `${label}: ${env} ${part} lacks ${host}`);
    for (const host of hosts) assert.ok(own.includes(host), `${label}: ${env} ${part} names ${host}`);
  }
}

function assertBareRenderThrows(label: string): void {
  assert.throws(
    () => renderToStaticMarkup(createElement(OriginsText)),
    /without bound origins/,
    `${label}: a render with no binding must throw`,
  );
}

// --- rows -----------------------------------------------------------------------------------

test('a: concurrent sends for different environments keep their own origins', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore(1);
  const jobs: Array<Promise<void>> = [];
  const expected: Array<{ subject: string; env: MailEnv }> = [];
  for (let i = 0; i < 12; i += 1) {
    const env: MailEnv = i % 2 === 0 ? 'live' : 'beta';
    const subject = `a-${i}-${env}`;
    expected.push({ subject, env });
    jobs.push(
      (async () => {
        // Interleave: stagger the start of each send by a different number of turns.
        for (let turn = 0; turn < i % 4; turn += 1) await new Promise((resolve) => setImmediate(resolve));
        await sendEmail(input(env, subject), { budgetStore: store });
      })(),
    );
  }
  await Promise.all(jobs);
  assert.equal(calls.length, expected.length);
  for (const { subject, env } of expected) assertOnlyEnv(callFor(calls, subject), env, subject);
});

test('b: sequential sends for different environments in one async chain each use their own', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore();
  const order: MailEnv[] = ['live', 'beta', 'live', 'beta', 'beta', 'live'];
  for (const [i, env] of order.entries()) {
    await sendEmail(input(env, `b-${i}-${env}`), { budgetStore: store });
  }
  assert.equal(calls.length, order.length);
  for (const [i, env] of order.entries()) assertOnlyEnv(callFor(calls, `b-${i}-${env}`), env, `b-${i}`);
});

test('c: after a bound render has finished, a bare render in the same async chain throws', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore();
  assertBareRenderThrows('before anything');

  await sendEmail(input('live', 'c-live'), { budgetStore: store });
  assertBareRenderThrows('after a finished live send');

  await sendEmail(input('beta', 'c-beta'), { budgetStore: store });
  assertBareRenderThrows('after a finished beta send');

  // Directly in this chain, with no await in between, so a binding that outlives its render
  // would still be visible to the next statement.
  const bound = renderWithMailOrigins('beta', () => renderToStaticMarkup(createElement(OriginsText)));
  assert.ok(bound.includes(mailOriginsFor('beta').saoc));
  assertBareRenderThrows('after renderWithMailOrigins');

  runWithOrigins(mailOriginsFor('live'), () => renderToStaticMarkup(createElement(OriginsText)));
  assertBareRenderThrows('after runWithOrigins');
  assert.equal(calls.length, 2);
});

test('d: a render with no binding throws, the provider is never called, the send ends on its failure path', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore();
  const errors = t.mock.method(console, 'error', () => undefined);
  // Created here, outside any binding: running inside it reaches useEmailOrigins with no binding,
  // as a template rendered detached from sendEmail's scope would.
  const unbound = new AsyncResource('unbound-render');
  function DetachedProbe(): ReactElement {
    const origins = unbound.runInAsyncScope(() => readOrigins());
    return createElement('p', null, origins.saoc);
  }
  const detached = (): ReactElement => createElement(DetachedProbe);

  // sendEmail itself rejects with the render error and sends nothing.
  await assert.rejects(
    sendEmail(input('live', 'd-live', detached()), { budgetStore: store }),
    /without bound origins/,
  );
  await assert.rejects(
    sendEmail(input('beta', 'd-beta', detached()), { budgetStore: store }),
    /without bound origins/,
  );
  assert.equal(calls.length, 0, 'the provider was called for a mail that failed to render');

  // The post-commit confirmation path hands the error to its onError and never rethrows.
  const recorded: unknown[] = [];
  await deliverConfirmationEmailAfterCommit(
    () => sendEmail(input('live', 'd-confirm', detached()), { budgetStore: store }),
    (error) => void recorded.push(error),
  );
  assert.equal(recorded.length, 1);
  assert.match(recorded[0] instanceof Error ? recorded[0].message : String(recorded[0]), /without bound origins/);

  // The reconciliation alert path records the failed environment and marks no order sent.
  const result = await sendReconciliationAlert([strandedOrder('d-order', false)], {
    send: (message) => sendEmail({ ...message, react: detached() }, { budgetStore: store }),
  });
  assert.deepEqual(result, { sentOrderIds: [], failedEnvs: ['live'] });
  assert.equal(calls.length, 0, 'the provider was called on a failed path');
  assert.ok(errors.mock.callCount() >= 1, 'the reconciliation failure path did not log its failure');
});

test('e: a send started inside another send\'s scope uses its own environment', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore();
  const inner: Array<Promise<void>> = [];
  const nestedMarkup: string[] = [];
  const afterNested: Array<{ saoc: string; nos: string }> = [];

  function Spawner(): ReactElement {
    // Started during the outer (live) render, so it begins inside the outer binding.
    inner.push(sendEmail(input('beta', 'e-inner-beta'), { budgetStore: store }));
    // A nested sync render for another environment, then back in the outer scope.
    nestedMarkup.push(renderWithMailOrigins('beta', () => renderToStaticMarkup(createElement(OriginsText))));
    afterNested.push(useEmailOrigins());
    return createElement(OriginsText);
  }

  await sendEmail(input('live', 'e-outer-live', createElement(EmailShell, SHELL_PROPS, createElement(Spawner))), {
    budgetStore: store,
  });
  // The outer send renders twice (html and text), so the template spawns one inner send per render.
  assert.ok(inner.length >= 1, 'the template spawned no inner send');
  await Promise.all(inner);

  assertOnlyEnv(callFor(calls, 'e-outer-live'), 'live', 'outer');
  const innerCalls = calls.filter((call) => call.subject === withTestSubjectPrefix('e-inner-beta'));
  assert.equal(innerCalls.length, inner.length);
  for (const call of innerCalls) assertOnlyEnv(call, 'beta', 'inner');
  assert.equal(calls.length, 1 + inner.length);
  assert.equal(nestedMarkup.length, inner.length);
  for (const markup of nestedMarkup) {
    const hosts = hostsIn(markup);
    assert.ok(hosts.length > 0);
    for (const host of hosts) assert.ok(originHosts('beta').includes(host), `nested render named ${host}`);
  }
  assert.deepEqual(
    afterNested,
    afterNested.map(() => mailOriginsFor('live')),
    'the outer scope was not restored after the nested render',
  );
});

test('f: a render that throws midway leaves no binding behind', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore();
  function Boom(): ReactElement {
    useEmailOrigins();
    throw new Error('boom midway');
  }
  const boom = (): ReactElement => createElement(Boom);

  await assert.rejects(sendEmail(input('live', 'f-boom-live', boom()), { budgetStore: store }), /boom midway/);
  assert.equal(calls.length, 0);
  assertBareRenderThrows('after a failed live send');

  await assert.rejects(sendEmail(input('beta', 'f-boom-beta', boom()), { budgetStore: store }), /boom midway/);
  assertBareRenderThrows('after a failed beta send');

  assert.throws(() => renderWithMailOrigins('live', () => renderToStaticMarkup(boom())), /boom midway/);
  assertBareRenderThrows('after a failed direct render');

  // The next bound send is correct, and each environment still gets only its own.
  await sendEmail(input('beta', 'f-next-beta'), { budgetStore: store });
  await sendEmail(input('live', 'f-next-live'), { budgetStore: store });
  assertOnlyEnv(callFor(calls, 'f-next-beta'), 'beta', 'next beta');
  assertOnlyEnv(callFor(calls, 'f-next-live'), 'live', 'next live');
  assertBareRenderThrows('after the recovery sends');
});

test('g: environment unknown renders nothing, never calls the provider, and fails', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore();
  let renders = 0;
  function Counting(): ReactElement {
    renders += 1;
    return createElement(OriginsText);
  }

  await assert.rejects(
    sendEmail(input('unknown', 'g-unknown', createElement(Counting)), { budgetStore: store }),
    (error: unknown) => error instanceof MailRefusedError && error.reason === 'unknown-environment',
  );
  assert.equal(renders, 0, 'a template was rendered for an unknown environment');
  assert.equal(calls.length, 0, 'the provider was called for an unknown environment');
  assert.equal(store.consumed, 0, 'the budget was touched for an unknown environment');

  // The existing failure path of the post-commit senders: handed to onError, never thrown.
  const recorded: unknown[] = [];
  await deliverConfirmationEmailAfterCommit(
    () => sendEmail(input('unknown', 'g-confirm', createElement(Counting)), { budgetStore: store }),
    (error) => void recorded.push(error),
  );
  assert.equal(recorded.length, 1);
  assert.ok(recorded[0] instanceof MailRefusedError);
  assert.equal(renders, 0);
  assert.equal(calls.length, 0);
  assertBareRenderThrows('after the refused sends');
});

function strandedOrder(orderId: string, issuedInTestMode: boolean): StrandedOrder {
  return {
    orderId,
    issuedInTestMode,
    showId: 'show-1',
    buyerName: 'Buyer',
    buyerEmail: 'buyer@example.test',
    amount: 100,
    status: 'reserved',
    expiresAt: null,
    idempotencyKey: `key-${orderId}`,
    purchasedAt: null,
    gateway: null,
    gatewayPaymentId: null,
    m_payment_id: `pay-${orderId}`,
    pf_payment_id: null,
  };
}

test('h: one reconciliation run over a live and a beta order mails each with its own origins', async (t) => {
  const calls = stubProvider(t);
  const store = grantingStore();
  const result = await sendReconciliationAlert(
    [strandedOrder('h-live-order', false), strandedOrder('h-beta-order', true)],
    { send: (message) => sendEmail(message, { budgetStore: store }) },
  );
  assert.deepEqual(result, { sentOrderIds: ['h-live-order', 'h-beta-order'], failedEnvs: [] });
  assert.equal(calls.length, 2, 'one mail per environment');
  const live = calls.filter((call) => call.html.includes('h-live-order'));
  const beta = calls.filter((call) => call.html.includes('h-beta-order'));
  assert.equal(live.length, 1);
  assert.equal(beta.length, 1);
  assert.ok(!live[0].html.includes('h-beta-order'), 'the live alert lists a beta order');
  assert.ok(!beta[0].html.includes('h-live-order'), 'the beta alert lists a live order');
  for (const [part, body] of [['html', live[0].html], ['text', live[0].text]] as const) {
    const hosts = hostsIn(body);
    assert.ok(hosts.length > 0, `live alert ${part} names no SAOC host`);
    for (const host of hosts) assert.ok(originHosts('live').includes(host), `live alert ${part} names ${host}`);
  }
  for (const [part, body] of [['html', beta[0].html], ['text', beta[0].text]] as const) {
    const hosts = hostsIn(body);
    assert.ok(hosts.length > 0, `beta alert ${part} names no SAOC host`);
    for (const host of hosts) assert.ok(originHosts('beta').includes(host), `beta alert ${part} names ${host}`);
  }
  assert.equal(store.consumed, 1, 'only the beta alert uses the daily budget');
});
