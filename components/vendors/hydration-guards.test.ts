import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { NewsletterSignup } from '../newsletter/NewsletterSignup';
import { VendorStandPaymentForm } from './VendorStandPaymentForm';
import { verifyVendorCode } from './verify-code-request';

// renderToStaticMarkup uses the server snapshot, i.e. exactly what the browser shows before
// React hydrates.

function tagContaining(html: string, needle: string): string {
  const tags = html.match(/<(?:button|input|form)\b[^>]*>/g) ?? [];
  const found = tags.find((tag) => tag.includes(needle));
  assert.ok(found, `no tag containing ${needle}`);
  return found;
}

test('stand payment: Pay Now is disabled before hydration', () => {
  const html = renderToStaticMarkup(
    createElement(VendorStandPaymentForm, { token: 't', businessName: 'Acme' }),
  );
  const button = tagContaining(html, 'type="submit"');
  assert.match(button, /\bdisabled=""/);
  assert.match(html, /Pay Now/);
});

test('stand payment: form posts and has no action, so the token URL is never rewritten', () => {
  const html = renderToStaticMarkup(
    createElement(VendorStandPaymentForm, { token: 't', businessName: 'Acme' }),
  );
  const form = tagContaining(html, '<form');
  assert.match(form, /method="post"/);
  assert.doesNotMatch(form, /\baction=/);
});

test('stand payment: booth size radios are disabled before hydration', () => {
  const html = renderToStaticMarkup(
    createElement(VendorStandPaymentForm, { token: 't', businessName: 'Acme' }),
  );
  const radios = (html.match(/<input\b[^>]*type="radio"[^>]*>/g) ?? []);
  assert.ok(radios.length > 1, 'expected several booth size radios');
  for (const radio of radios) assert.match(radio, /\bdisabled=""/);
});

test('newsletter: email, topics and submit are disabled and the form is aria-busy before hydration', () => {
  const html = renderToStaticMarkup(
    createElement(NewsletterSignup, {
      site: 'saoc',
      showCopyGap: false,
      source: 'saoc-footer',
      emailLabel: 'Email',
      placeholder: 'you@example.com',
      submitLabel: 'Subscribe',
      inputId: 'nl-email',
    }),
  );
  assert.match(tagContaining(html, 'type="email"'), /\bdisabled=""/);
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
  assert.match(tagContaining(html, '<form'), /aria-busy="true"/);
  const topics = html.match(/<input\b[^>]*type="checkbox"[^>]*>/g) ?? [];
  assert.ok(topics.length > 0);
  for (const topic of topics) assert.match(topic, /\bdisabled=""/);
});

test('code entry: success path refreshes the route and never reloads the page', () => {
  const source = readFileSync(
    new URL('./VendorRegistrationCodeEntryForm.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /location\.reload/);
  assert.match(source, /router\.refresh\(\)/);
});

test('verifyVendorCode: resolves ok on a successful verify response', async () => {
  const calls: unknown[][] = [];
  const fetchImpl = (async (...args: unknown[]) => {
    calls.push(args);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const result = await verifyVendorCode({ businessName: 'Acme', codeId: '1234', fetchImpl });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0]?.[0], '/api/vendors/register/verify-code');
});

test('verifyVendorCode: surfaces the server error, then a network failure message', async () => {
  const rejected = (async () =>
    new Response(JSON.stringify({ error: 'Wrong code' }), { status: 403 })) as typeof fetch;
  assert.deepEqual(await verifyVendorCode({ businessName: 'A', codeId: '1', fetchImpl: rejected }), {
    ok: false,
    message: 'Wrong code',
  });
  const offline = (async () => {
    throw new Error('offline');
  }) as typeof fetch;
  const result = await verifyVendorCode({ businessName: 'A', codeId: '1', fetchImpl: offline });
  assert.equal(result.ok, false);
});
