import assert from 'node:assert/strict';
import test from 'node:test';

import { INITIAL_STATE } from './vendor-register-form-initial-state';
import {
  errorsForStep,
  firstStepWithErrors,
  LAST_VENDOR_REGISTER_STEP_INDEX,
  nextShownStepIndex,
  previousShownStepIndex,
  shownVendorRegisterStepIndexes,
  stepIndexOfErrorKey,
  validateVendorRegisterStep,
  VENDOR_REGISTER_STEPS,
} from './vendor-register-steps';

test('there are thirteen pages, in the agreed order', () => {
  assert.deepEqual(
    VENDOR_REGISTER_STEPS.map((step) => step.title),
    [
      'Before you start',
      'Your business',
      'Address',
      'What you will sell',
      'Contact people',
      'Your stand',
      'Power, water and gas',
      'Staff, set-up and pack-up',
      'Your show listing',
      'On the day',
      'Food',
      'Check your answers',
      'Agree and send',
    ],
  );
  assert.equal(LAST_VENDOR_REGISTER_STEP_INDEX, 12);
});

test('Food is skipped unless a food category is ticked', () => {
  const foodIndex = VENDOR_REGISTER_STEPS.findIndex((step) => step.id === 'food');
  const plain = INITIAL_STATE;
  const food = { ...INITIAL_STATE, vendorCategory: ['food-beverage-retailer'] };
  assert.equal(shownVendorRegisterStepIndexes(plain).length, 12, 'start plus 11 numbered steps');
  assert.equal(shownVendorRegisterStepIndexes(food).length, 13, 'start plus 12 numbered steps');
  assert.equal(nextShownStepIndex(foodIndex - 1, plain), foodIndex + 1);
  assert.equal(nextShownStepIndex(foodIndex - 1, food), foodIndex);
  assert.equal(previousShownStepIndex(foodIndex + 1, plain), foodIndex - 1);
  assert.equal(previousShownStepIndex(foodIndex + 1, food), foodIndex);
  assert.equal(nextShownStepIndex(LAST_VENDOR_REGISTER_STEP_INDEX, plain), null);
  assert.equal(previousShownStepIndex(0, plain), null);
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

test('the welcome page asks nothing', () => {
  assert.deepEqual(validateVendorRegisterStep(INITIAL_STATE, 0), []);
});

test('an empty business page reports only its own fields', () => {
  const errors = validateVendorRegisterStep(INITIAL_STATE, 1);
  assert.ok(errors.length > 0);
  for (const raw of errors) assert.equal(stepIndexOfErrorKey(raw.split(' ')[0]), 1, raw);
  assert.ok(errors.some((raw) => raw.startsWith('businessName ')));
  assert.ok(!errors.some((raw) => raw.startsWith('contactPersonName ')));
  assert.ok(!errors.some((raw) => raw.startsWith('termsAccepted ')));
});

test('terms acceptance is a last-step error', () => {
  const errors = validateVendorRegisterStep(INITIAL_STATE, LAST_VENDOR_REGISTER_STEP_INDEX);
  assert.ok(errors.some((raw) => raw.startsWith('termsAccepted ')));
});

test('electrical and gas cell keys go to the power page, unknown keys to the last step', () => {
  const power = VENDOR_REGISTER_STEPS.findIndex((step) => step.id === 'power');
  assert.equal(stepIndexOfErrorKey('quantity'), power);
  assert.equal(stepIndexOfErrorKey('cylinderCount'), power);
  assert.equal(stepIndexOfErrorKey('input'), LAST_VENDOR_REGISTER_STEP_INDEX);
});

test('errorsForStep keeps the original order and drops other steps', () => {
  const raw = [
    'termsAccepted must be true',
    'businessName is required and must be a non-empty string',
    'boothSize is required and must be a non-empty string',
  ];
  assert.deepEqual(errorsForStep(raw, 1), [raw[1]]);
  assert.deepEqual(errorsForStep(raw, LAST_VENDOR_REGISTER_STEP_INDEX), [raw[0]]);
});

test('firstStepWithErrors is the lowest step with an error', () => {
  assert.equal(firstStepWithErrors([]), null);
  assert.equal(
    firstStepWithErrors([
      'termsAccepted must be true',
      'boothSize is required and must be a non-empty string',
    ]),
    5,
  );
});
