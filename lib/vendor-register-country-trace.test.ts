import assert from 'node:assert/strict';
import test from 'node:test';

import { INITIAL_STATE } from './vendor-register-form-initial-state';
import { buildVendorRegistrationPayload } from './vendor-register-form-payload';
import { buildVendorSubmission, validateVendorSubmissionInput } from './vendor-submissions';

// D5 trace: a country chosen in the combobox reaches the payload, passes the validator and is
// stored unchanged. Free text that is not a list entry is refused, never silently stored blank.
test('a chosen country survives payload, validation and the stored document', () => {
  // buildVendorRegistrationPayload returns `unknown`; the payload is a plain JSON object.
  const payload = buildVendorRegistrationPayload({
    ...INITIAL_STATE,
    countryOfBusinessRegistration: 'South Africa',
  }) as Record<string, unknown>;
  assert.equal(payload.countryOfBusinessRegistration, 'South Africa');
  const validation = validateVendorSubmissionInput({ ...payload });
  const countryErrors = validation.valid
    ? []
    : validation.errors.filter((e) => e.startsWith('countryOfBusinessRegistration'));
  assert.deepEqual(countryErrors, []);
  const stored = buildVendorSubmission(payload as never, new Date());
  assert.equal(stored.countryOfBusinessRegistration, 'South Africa');
});

test('text that is not a listed country is a validation error', () => {
  const validation = validateVendorSubmissionInput({ countryOfBusinessRegistration: 'Souf Africa' });
  assert.ok(!validation.valid && validation.errors.some((e) => e.startsWith('countryOfBusinessRegistration')));
});
