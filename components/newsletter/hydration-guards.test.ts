import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { SponsorEnquiryForm } from '../sponsors/SponsorEnquiryForm';
import { PreferencesForm } from './PreferencesForm';
import { UnsubscribeByEmailForm } from './UnsubscribeByEmailForm';

// renderToStaticMarkup uses the server snapshot, i.e. exactly what the browser shows before
// React hydrates (round2 BUG 7).

function tagContaining(html: string, needle: string): string {
  const tags = html.match(/<(?:button|input|form)\b[^>]*>/g) ?? [];
  const found = tags.find((tag) => tag.includes(needle));
  assert.ok(found, `no tag containing ${needle}`);
  return found;
}

function assertGuarded(html: string): void {
  const form = tagContaining(html, '<form');
  assert.match(form, /method="post"/);
  assert.match(form, /aria-busy="true"/);
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
}

test('sponsor enquiry: posts and submit is disabled before hydration', () => {
  assertGuarded(renderToStaticMarkup(createElement(SponsorEnquiryForm, { site: 'saoc' })));
});

test('unsubscribe by email: posts and submit is disabled before hydration', () => {
  assertGuarded(renderToStaticMarkup(createElement(UnsubscribeByEmailForm, { site: 'saoc' })));
});

test('preferences: posts and save is disabled before hydration', () => {
  assertGuarded(
    renderToStaticMarkup(
      createElement(PreferencesForm, {
        token: 't',
        site: 'saoc',
        maskedEmail: 'a***@example.com',
        allRemoved: false,
        topics: ['saoc'],
        available: ['saoc'],
      }),
    ),
  );
});
