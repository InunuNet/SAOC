import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { NewsletterSignup } from '../newsletter/NewsletterSignup';
import { VendorRegisterForm } from './VendorRegisterForm';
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

test('vendor register: submit and fields are disabled before hydration', () => {
  const html = renderToStaticMarkup(createElement(VendorRegisterForm, {}));
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
  assert.match(tagContaining(html, 'name="businessName"'), /\bdisabled=""/);
});

test('newsletter: email is read-only and submit disabled before hydration', () => {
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
  assert.match(tagContaining(html, 'type="email"'), /\breadOnly=""/);
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
  assert.match(tagContaining(html, '<form'), /method="post"/);
});
