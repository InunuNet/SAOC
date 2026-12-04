import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VendorCheckboxField } from './VendorCheckboxField';

const NOOP = () => undefined;
const props = {
  fieldKey: 'termsAccepted',
  label: 'I accept',
  value: false,
  onChange: NOOP,
  disabled: false,
  required: true,
};

// The markup the vendor registration form renders today (no alignTop prop), plus shrink-0 on the box.
const VENDOR_MARKUP =
  '<label for="vendor-register-termsAccepted" class="flex min-h-11 items-center gap-2.5 font-sans text-[15px] leading-relaxed text-ink">' +
  '<input id="vendor-register-termsAccepted" type="checkbox" required="" class="size-6 shrink-0 rounded-sm border border-rule outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-primary focus-visible:outline-offset-[3px] disabled:opacity-60 mt-0.5" name="termsAccepted"/>' +
  '<span>I accept</span></label>';

test('without alignTop the vendor checkbox markup is unchanged and centred', () => {
  assert.equal(renderToStaticMarkup(createElement(VendorCheckboxField, props)), VENDOR_MARKUP);
  assert.equal(
    renderToStaticMarkup(createElement(VendorCheckboxField, { ...props, alignTop: false })),
    VENDOR_MARKUP,
  );
});

test('alignTop is opt-in: the label top-aligns and nothing else changes', () => {
  const top = renderToStaticMarkup(createElement(VendorCheckboxField, { ...props, alignTop: true }));
  assert.equal(top, VENDOR_MARKUP.replace('items-center', 'items-start'));
});
