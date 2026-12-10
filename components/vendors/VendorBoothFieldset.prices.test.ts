import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { formatRand } from '../nos/cheapest-admission';
import { INITIAL_STATE } from '../../lib/vendor-register-form-initial-state';
import { buildVendorStandPriceQuotes } from '../../lib/vendor-stand-price-quote';
import {
  VENDOR_STAND_BOOTH_SIZES,
  resolveVendorStandPrice,
} from '../../lib/vendor-stand-pricing';
import { VendorBoothFieldset } from './VendorBoothFieldset';

const noop = () => {};
const CUTOFF_ISO = '2027-06-30T21:59:59.000Z';
const EARLY_BIRD_NOW = new Date('2027-01-15T10:00:00.000Z');
const REGULAR_NOW = new Date('2027-08-01T10:00:00.000Z');

function render(standPrices: ReturnType<typeof buildVendorStandPriceQuotes> | undefined): string {
  return renderToStaticMarkup(
    createElement(VendorBoothFieldset, {
      state: INITIAL_STATE,
      onFieldChange: noop,
      disabled: false,
      standPrices,
    }),
  );
}

function shownAmounts(html: string): string[] {
  return [...html.matchAll(/data-stand-price=""[^>]*>([^<]*)<\/strong>/g)].map((m) => m[1]);
}

// No early-bird discount applies (Brad 9 Dec 2026): the same prices show before and after the cutoff.
for (const [when, now] of [
  ['before the cutoff', EARLY_BIRD_NOW],
  ['after the cutoff', REGULAR_NOW],
] as const) {
  test(`registration form shows resolveVendorStandPrice amounts, ${when}`, () => {
    const html = render(buildVendorStandPriceQuotes(now, CUTOFF_ISO));
    const expected = VENDOR_STAND_BOOTH_SIZES.map((size) => {
      const resolution = resolveVendorStandPrice(size, now, CUTOFF_ISO);
      assert.ok(resolution.ok, `size ${size} must resolve`);
      return formatRand(resolution.amount).replace(/&nbsp;| /g, ' ');
    });
    const shown = shownAmounts(html).map((s) => s.replace(/&nbsp;| /g, ' '));
    assert.deepEqual(shown, expected);
    assert.deepEqual(shown, ['R3,500', 'R6,500', 'R9,680']);
    assert.equal(html.includes('Early-bird '), false);
  });
}

test('unresolvable prices show the size labels without any amount', () => {
  for (const standPrices of [null, undefined]) {
    const html = render(standPrices);
    assert.equal(shownAmounts(html).length, 0);
    assert.match(html, /1 Single Stand/);
    assert.match(html, /3 Stands \(Triple\)/);
  }
});
