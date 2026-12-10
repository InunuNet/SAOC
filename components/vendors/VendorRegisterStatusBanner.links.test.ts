// Each placed error in the summary is a link to its field; an unplaced one stays plain text.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VendorRegisterStatusBanner } from './VendorRegisterStatusBanner';

test('placed errors link to their field, unplaced ones do not', () => {
  const markup = renderToStaticMarkup(
    createElement(VendorRegisterStatusBanner, {
      descriptor: {
        kind: 'validation-error',
        message: 'Please fix the following.',
        fieldErrors: ['businessName is required', 'zzzUnknownKey is required'],
      },
    }),
  );
  assert.match(markup, /<a href="#vendor-register-businessName"/);
  assert.doesNotMatch(markup, /vendor-register-zzzUnknownKey/);
});
