import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { INITIAL_STATE } from '../../lib/vendor-register-form-initial-state';
import { VendorCheckboxGroupField } from './VendorCheckboxGroupField';
import { VendorDeclarationFieldset } from './VendorDeclarationFieldset';
import { VendorStorageFieldset } from './VendorStorageFieldset';

const noop = () => {};
const props = { state: INITIAL_STATE, onFieldChange: noop, disabled: false };

function classOf(html: string, id: string): string {
  const tag = (html.match(/<input\b[^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`id="${id}"`),
  );
  assert.ok(tag, `no input with id ${id}`);
  const match = tag.match(/class="([^"]*)"/);
  assert.ok(match, `input ${id} has no class`);
  return match[1];
}

// round2 G20: beside long text a flex label squeezes a tick box to about 13 x 12 px unless it
// carries shrink-0, as the other 24 px tick boxes (VendorCheckboxGroupField) already do.
test('storage and terms tick boxes keep the 24 px size of the other tick boxes', () => {
  const group = renderToStaticMarkup(
    createElement(VendorCheckboxGroupField, {
      fieldKey: 'vendorCategory',
      label: 'Category',
      options: [{ value: 'a', label: 'A' }],
      value: [],
      onChange: noop,
      disabled: false,
      required: true,
    }),
  );
  const reference = classOf(group, 'vendor-register-vendorCategory-a').split(' ');
  assert.ok(reference.includes('size-6') && reference.includes('shrink-0'));

  const storage = classOf(
    renderToStaticMarkup(createElement(VendorStorageFieldset, props)),
    'vendor-register-storageRiskAcknowledged',
  ).split(' ');
  const terms = classOf(
    renderToStaticMarkup(createElement(VendorDeclarationFieldset, props)),
    'vendor-register-termsAccepted',
  ).split(' ');
  for (const classes of [storage, terms]) {
    assert.ok(classes.includes('size-6'));
    assert.ok(classes.includes('shrink-0'));
  }
});
