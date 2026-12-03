import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { NewsletterSignup } from '../newsletter/NewsletterSignup';
import { VendorRegistrationCodeEntryForm } from './VendorRegistrationCodeEntryForm';
import { VendorStandPaymentForm } from './VendorStandPaymentForm';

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

test('code entry: business name, code and submit are disabled before hydration', () => {
  const html = renderToStaticMarkup(createElement(VendorRegistrationCodeEntryForm, {}));
  assert.match(tagContaining(html, 'code-entry-business-name'), /\bdisabled=""/);
  assert.match(tagContaining(html, 'name="codeId"'), /\bdisabled=""/);
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
});
