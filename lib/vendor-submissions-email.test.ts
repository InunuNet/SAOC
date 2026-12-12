import assert from 'node:assert/strict';
import test from 'node:test';

import { validateVendorSubmissionInput } from './vendor-submissions.ts';

const EMAIL_ERROR = 'contactEmail must be a valid email address';

function emailErrors(contactEmail: string): string[] {
  return validateVendorSubmissionInput({ contactEmail }).errors.filter(
    (message) => message === EMAIL_ERROR,
  );
}

const REJECTED = [
  'a@https://evil.example/login',
  'a@evil.example/login',
  'a@evil.example:8080',
  'a@b.co,c@d.co',
  'a@nodot',
  'a b@x.co.za',
];

const ACCEPTED = [
  'name.surname@gmail.com',
  'a+tag@x.co.za',
  'UPPER@X.CO.ZA',
  'first-last@mail.sub-domain.example.co.za',
];

for (const address of REJECTED) {
  test(`server validation rejects ${address}`, () => {
    assert.deepEqual(emailErrors(address), [EMAIL_ERROR]);
  });
}

for (const address of ACCEPTED) {
  test(`server validation accepts ${address}`, () => {
    assert.deepEqual(emailErrors(address), []);
  });
}
