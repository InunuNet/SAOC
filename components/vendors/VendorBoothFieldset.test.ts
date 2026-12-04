import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { INITIAL_STATE } from '../../lib/vendor-register-form-initial-state';
import { VendorBoothFieldset } from './VendorBoothFieldset';

const noop = () => {};
const SERVER_OTHER_VEHICLE_MAX = 100; // lib/vendor-submissions.ts FIELD_MAX_LENGTHS

// round2 BUG 5: the browser limit must equal the server limit.
test('other vehicle description input stops at the server limit', () => {
  const html = renderToStaticMarkup(
    createElement(VendorBoothFieldset, {
      state: INITIAL_STATE,
      onFieldChange: noop,
      disabled: false,
    }),
  );
  const tags = html.match(/<input\b[^>]*>/g) ?? [];
  const input = tags.find((tag) => tag.includes('otherVehicleDescription'));
  assert.ok(input, 'other vehicle description input not found');
  assert.match(input, new RegExp(`maxLength="${SERVER_OTHER_VEHICLE_MAX}"`, 'i'));
});
