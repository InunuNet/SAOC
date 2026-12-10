import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VendorApplyForm } from './VendorApplyForm';
import type { VendorStandPriceQuote } from '@/lib/vendor-stand-price-quote';
import { vendorApplicationStandSizeLabel } from '@/lib/vendor-application-stand-size-label';

const GROUP_ID = 'vendor-register-indicativeBoothCount';

// Quotes shaped as resolveVendorStandPriceQuotes returns them; only the fields the tag reads.
function quote(size: 1 | 2 | 3, amount: number): VendorStandPriceQuote {
  return { size, amount, amountCents: amount * 100, regularAmount: null };
}

const QUOTES = [quote(1, 3500), quote(2, 6500), quote(3, 9680)];

function radioTags(html: string): string[] {
  return (html.match(/<input\b[^>]*type="radio"[^>]*>/g) ?? []).filter((tag) =>
    tag.includes(`id="${GROUP_ID}-`),
  );
}

test('stand size is a three-way radio group, not a number box', () => {
  const html = renderToStaticMarkup(createElement(VendorApplyForm, { standPrices: QUOTES }));
  assert.equal(radioTags(html).length, 3);
  for (const value of ['1', '2', '3']) {
    assert.ok(html.includes(`id="${GROUP_ID}-${value}"`), `radio ${value}`);
  }
  assert.doesNotMatch(html, /type="number"/);
  assert.doesNotMatch(html, /Indicative number of stands/);
  assert.doesNotMatch(html, /One stand is 2\.5m x 3m\./);
  assert.match(html, /<legend[^>]*>Stand size required<\/legend>/);
});

test('no option is pre-selected', () => {
  const html = renderToStaticMarkup(createElement(VendorApplyForm, { standPrices: QUOTES }));
  for (const tag of radioTags(html)) assert.doesNotMatch(tag, /checked/);
});

test('every option shows its server price; none when prices are absent', () => {
  const withPrices = renderToStaticMarkup(createElement(VendorApplyForm, { standPrices: QUOTES }));
  assert.equal((withPrices.match(/data-stand-price/g) ?? []).length, 3);
  for (const rand of ['3 500', '6 500', '9 680']) {
    assert.ok(
      withPrices.replace(/[  ,]/g, ' ').includes(rand) ||
        withPrices.includes(rand.replace(' ', '')),
      `price ${rand}`,
    );
  }
  const without = renderToStaticMarkup(createElement(VendorApplyForm, { standPrices: null }));
  assert.equal((without.match(/data-stand-price/g) ?? []).length, 0);
  assert.equal(radioTags(without).length, 3);
});

test('fields without a hint carry no aria-describedby', () => {
  const html = renderToStaticMarkup(createElement(VendorApplyForm, { standPrices: null }));
  const tag = (html.match(/<input\b[^>]*>/g) ?? []).find((t) =>
    t.includes('id="vendor-register-businessName"'),
  );
  assert.ok(tag);
  assert.doesNotMatch(tag, /aria-describedby/);
});

test('admin label maps the stored number and keeps unknown values visible', () => {
  assert.equal(vendorApplicationStandSizeLabel(2), '2 Stands (Double) – 5m x 3m');
  assert.equal(vendorApplicationStandSizeLabel(7), '7');
  assert.equal(vendorApplicationStandSizeLabel(undefined), '');
});
