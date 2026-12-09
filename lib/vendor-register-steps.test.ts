import assert from 'node:assert/strict';
import test from 'node:test';

import { INITIAL_STATE } from './vendor-register-form-initial-state';
import {
  errorsForStep,
  firstStepWithErrors,
  LAST_VENDOR_REGISTER_STEP_INDEX,
  stepIndexOfErrorKey,
  validateVendorRegisterStep,
  VENDOR_REGISTER_STEPS,
} from './vendor-register-steps';

test('there are seven steps, in the agreed order', () => {
  assert.deepEqual(
    VENDOR_REGISTER_STEPS.map((step) => step.title),
    [
      'Business details',
      'Contacts',
      'Stand',
      'Logistics',
      'Marketing',
      'Compliance',
      'Review and terms',
    ],
  );
  assert.equal(LAST_VENDOR_REGISTER_STEP_INDEX, 6);
});

test('every state field belongs to exactly one step', () => {
  const placed = VENDOR_REGISTER_STEPS.flatMap((step) => step.fieldKeys);
  assert.equal(new Set(placed).size, placed.length, 'a field is on two steps');
  const stateKeys = Object.keys(INITIAL_STATE).sort();
  const known = new Set(placed);
  const orphans = stateKeys.filter((key) => !known.has(key));
  assert.deepEqual(orphans, [], 'state fields with no step');
  const stray = placed.filter((key) => !(key in INITIAL_STATE));
  assert.deepEqual(stray, [], 'step fields not in the state');
});

test('an empty step 1 reports only step 1 fields', () => {
  const errors = validateVendorRegisterStep(INITIAL_STATE, 0);
  assert.ok(errors.length > 0);
  for (const raw of errors) assert.equal(stepIndexOfErrorKey(raw.split(' ')[0]), 0, raw);
  assert.ok(errors.some((raw) => raw.startsWith('businessName ')));
  assert.ok(!errors.some((raw) => raw.startsWith('contactPersonName ')));
  assert.ok(!errors.some((raw) => raw.startsWith('termsAccepted ')));
});

test('terms acceptance is a last-step error', () => {
  const errors = validateVendorRegisterStep(INITIAL_STATE, LAST_VENDOR_REGISTER_STEP_INDEX);
  assert.ok(errors.some((raw) => raw.startsWith('termsAccepted ')));
});

test('electrical cell keys go to Stand, gas cell keys to Compliance, unknown keys to the last step', () => {
  assert.equal(stepIndexOfErrorKey('quantity'), 2);
  assert.equal(stepIndexOfErrorKey('cylinderCount'), 5);
  assert.equal(stepIndexOfErrorKey('input'), LAST_VENDOR_REGISTER_STEP_INDEX);
});

test('errorsForStep keeps the original order and drops other steps', () => {
  const raw = [
    'termsAccepted must be true',
    'businessName is required and must be a non-empty string',
    'boothSize is required and must be a non-empty string',
  ];
  assert.deepEqual(errorsForStep(raw, 0), [raw[1]]);
  assert.deepEqual(errorsForStep(raw, 6), [raw[0]]);
});

test('firstStepWithErrors is the lowest step with an error', () => {
  assert.equal(firstStepWithErrors([]), null);
  assert.equal(
    firstStepWithErrors([
      'termsAccepted must be true',
      'boothSize is required and must be a non-empty string',
    ]),
    2,
  );
});
