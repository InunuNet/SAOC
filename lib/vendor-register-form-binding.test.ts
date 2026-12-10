import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isVendorRegisterFormBindingValid,
  vendorRegisterFormBinding,
} from './vendor-register-form-binding.ts';
import { describeVendorRegistrationResponse } from './vendor-register-response.ts';

const SECRET = 'binding-test-secret';

test('the binding is stable and valid only for its own application, whatever the code generation', () => {
  const a = vendorRegisterFormBinding(SECRET, 'AppA');
  assert.equal(a, vendorRegisterFormBinding(SECRET, 'AppA'));
  assert.ok(isVendorRegisterFormBindingValid(SECRET, 'AppA', a));
  assert.equal(isVendorRegisterFormBindingValid(SECRET, 'AppB', a), false);
  assert.equal(isVendorRegisterFormBindingValid('other-secret', 'AppA', a), false);
});

test('missing, empty and non-string values are refused', () => {
  for (const bad of [undefined, null, '', 0, {}, ['x'], 'short']) {
    assert.equal(isVendorRegisterFormBindingValid(SECRET, 'AppA', bad), false);
  }
});

test('a 409 form-session-mismatch maps to its own kind with the plain message', () => {
  const result = describeVendorRegistrationResponse(409, { error: 'form-session-mismatch' });
  assert.equal(result.kind, 'form-session-mismatch');
  assert.equal(result.message, 'This form belongs to a different business. Reload the page to carry on.');
});
