import assert from 'node:assert/strict';
import test from 'node:test';

import { composePhone, foldPhoneErrors, phoneProblem, PHONE_PROBLEM_MESSAGES } from './phone.ts';
import { INITIAL_STATE } from './vendor-register-form-initial-state.ts';
import { validateVendorRegisterFormClientSide } from './vendor-register-form-validation.ts';
import { humaniseFieldError, summaryErrorLines } from './vendor-register-response.ts';
import { validateVendorSubmissionInput } from './vendor-submissions.ts';

const SA_MESSAGE = 'Enter a 10-digit number, like 082 123 4567.';

test('a South African number with a stray extra digit says how many digits to enter', () => {
  // Brad typed 08292324712: one digit too many once the leading 0 is dropped.
  const value = composePhone('27', '08292324712');
  assert.equal(phoneProblem(value), 'sa-format');
  assert.equal(PHONE_PROBLEM_MESSAGES['sa-format'], SA_MESSAGE);
});

test('a South African number that is too short gets the same plain instruction', () => {
  assert.equal(phoneProblem(composePhone('27', '082 123 456')), 'sa-format');
});

test('another country code: too long and too short are told apart', () => {
  assert.equal(phoneProblem('+441234567890123456'), 'too-long');
  assert.equal(phoneProblem('+4412345'), 'too-short');
  assert.equal(PHONE_PROBLEM_MESSAGES['too-long'], 'Check the number: it looks too long.');
  assert.equal(PHONE_PROBLEM_MESSAGES['too-short'], 'Check the number: it looks too short.');
});

test('a valid number has no problem', () => {
  assert.equal(phoneProblem(composePhone('27', '082 123 4567')), null);
  assert.equal(phoneProblem('+442071234567'), null);
});

test('the server and the form give the same sentence for each phone field', () => {
  const bad = composePhone('27', '08292324712');
  const { errors } = validateVendorSubmissionInput({
    contactCellPhone: bad,
    alternativeContactNumber: bad,
    emergencyContactCellPhone: '+4412345',
  });
  const sentences = new Map(
    foldPhoneErrors(errors)
      .filter((message) => message.includes('phone'))
      .map((message) => [message.split(' ')[0], humaniseFieldError(message)]),
  );
  assert.equal(sentences.get('contactCellPhone'), SA_MESSAGE);
  assert.equal(sentences.get('alternativeContactNumber'), SA_MESSAGE);
  assert.equal(sentences.get('emergencyContactCellPhone'), PHONE_PROBLEM_MESSAGES['too-short']);
});

test('the form validator names the problem for the alternative number', () => {
  const errors = validateVendorRegisterFormClientSide({
    ...INITIAL_STATE,
    alternativeContactNumber: composePhone('27', '08292324712'),
  });
  const raw = errors.find((message) => message.startsWith('alternativeContactNumber '));
  assert.ok(raw !== undefined);
  assert.equal(humaniseFieldError(raw), SA_MESSAGE);
});

test('the error summary lists two bad phone numbers as exactly two lines, each naming its field', () => {
  const { errors } = validateVendorSubmissionInput({
    contactCellPhone: composePhone('27', '08292324712'),
    emergencyContactCellPhone: '+4412345',
  });
  const lines = summaryErrorLines(errors)
    .filter(({ raw }) => /^(contactCellPhone|emergencyContactCellPhone) /.test(raw))
    .map(({ text }) => text);
  assert.deepEqual(lines, [
    'Cell phone number: enter a 10-digit number, like 082 123 4567.',
    'Emergency contact cell phone number: check the number: it looks too short.',
  ]);
});
