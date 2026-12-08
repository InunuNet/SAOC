import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VendorApplyForm } from './VendorApplyForm';

function inputTag(html: string, id: string): string {
  const tag = (html.match(/<input\b[^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`id="${id}"`),
  );
  assert.ok(tag, `no input with id ${id}`);
  return tag;
}

test('the booth count field shows the booth size and the input is described by it', () => {
  const html = renderToStaticMarkup(createElement(VendorApplyForm));
  assert.match(
    html,
    /<p id="vendor-register-indicativeBoothCount-hint"[^>]*>One booth is 2\.5m x 3m\.<\/p>/,
  );
  assert.match(
    inputTag(html, 'vendor-register-indicativeBoothCount'),
    /aria-describedby="vendor-register-indicativeBoothCount-hint"/,
  );
});

test('fields without a hint carry no aria-describedby', () => {
  const html = renderToStaticMarkup(createElement(VendorApplyForm));
  assert.doesNotMatch(inputTag(html, 'vendor-register-businessName'), /aria-describedby/);
});
