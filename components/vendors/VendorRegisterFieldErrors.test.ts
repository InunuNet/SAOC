import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { INITIAL_STATE } from '../../lib/vendor-register-form-initial-state';
import { validateVendorRegisterFormClientSide } from '../../lib/vendor-register-form-validation';
import { placeVendorRegisterErrors } from '../../lib/vendor-register-field-errors';
import { humaniseFieldError } from '../../lib/vendor-register-response';
import { VendorBoothFieldset } from './VendorBoothFieldset';
import { VendorContactFieldset } from './VendorContactFieldset';
import { VendorCheckboxField } from './VendorCheckboxField';
import { VendorFieldErrorsContext } from './VendorFieldErrorsContext';

const noop = () => {};
const props = { state: INITIAL_STATE, onFieldChange: noop, disabled: false };

function renderWithErrors(
  component: typeof VendorContactFieldset,
  errors: Map<string, string>,
): string {
  return renderToStaticMarkup(
    createElement(
      VendorFieldErrorsContext.Provider,
      { value: errors },
      createElement(component, props),
    ),
  );
}

function tagFor(html: string, id: string): string {
  const tag = (html.match(/<(?:input|textarea|fieldset)\b[^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`id="${id}"`),
  );
  assert.ok(tag, `no element with id ${id}`);
  return tag;
}

// round2 G17: the sentence the summary prints for a field is also shown at that field.
test('an empty submit hands every reported field its own error sentence', () => {
  const errors = placeVendorRegisterErrors(
    validateVendorRegisterFormClientSide(INITIAL_STATE),
  ).placed;
  assert.equal(errors.get('businessName'), 'Business name is required.');
  assert.equal(errors.get('boothSize'), 'Stand size is required.');
  assert.equal(errors.get('termsAccepted'), 'Terms and Conditions must be accepted.');
  assert.equal(errors.get('contactEmail'), humaniseFieldError('contactEmail is required and must be a non-empty string'));
});

test('a text field shows its error, aria-invalid and aria-describedby', () => {
  const html = renderWithErrors(
    VendorContactFieldset,
    new Map([['businessName', 'Business name is required.']]),
  );
  const input = tagFor(html, 'vendor-register-businessName');
  assert.match(input, /aria-invalid="true"/);
  assert.match(input, /aria-describedby="vendor-register-businessName-error"/);
  assert.match(html, /<p id="vendor-register-businessName-error"[^>]*>Business name is required\.<\/p>/);
  assert.doesNotMatch(tagFor(html, 'vendor-register-physicalAddress'), /aria-invalid/);
});

test('the stand size radio group shows its error', () => {
  const html = renderWithErrors(
    VendorBoothFieldset,
    new Map([['boothSize', 'Stand size is required.']]),
  );
  const group = tagFor(html, 'vendor-register-boothSize');
  assert.match(group, /aria-invalid="true"/);
  assert.match(group, /aria-describedby="vendor-register-boothSize-error"/);
  assert.match(html, /id="vendor-register-boothSize-error"[^>]*>Stand size is required\./);
});

test('the terms tick box shows its error', () => {
  const html = renderToStaticMarkup(
    createElement(
      VendorFieldErrorsContext.Provider,
      { value: new Map([['termsAccepted', 'Terms and Conditions must be accepted.']]) },
      createElement(VendorCheckboxField, {
        fieldKey: 'termsAccepted',
        label: 'I agree to the Terms and Conditions',
        value: false,
        onChange: noop,
        disabled: false,
        required: true,
      }),
    ),
  );
  const box = tagFor(html, 'vendor-register-termsAccepted');
  assert.match(box, /aria-invalid="true"/);
  assert.match(box, /aria-describedby="vendor-register-termsAccepted-error"/);
  assert.match(html, /id="vendor-register-termsAccepted-error"[^>]*>Terms and Conditions must be accepted\./);
});

test('without errors no field is marked', () => {
  const html = renderToStaticMarkup(createElement(VendorContactFieldset, props));
  assert.doesNotMatch(html, /aria-invalid/);
});

test('the registration form provides the errors to its fieldsets', () => {
  const source = readFileSync(new URL('./VendorRegisterForm.tsx', import.meta.url), 'utf8');
  assert.match(source, /<VendorFieldErrorsContext\.Provider value=\{fieldErrors\}>/);
});

// round2 G18: a missing booth size is named by the label the form shows, not the generic line.
test('a missing stand size is reported with the form label', () => {
  assert.equal(
    humaniseFieldError('boothSize is required and must be a non-empty string'),
    'Stand size is required.',
  );
});
