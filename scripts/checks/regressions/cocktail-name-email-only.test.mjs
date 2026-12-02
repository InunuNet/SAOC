// Brad, 2 Dec 2026: the Sunset Cocktails registration collects name and email only. The same
// validator runs in the browser and in the checkout route. No network, Firestore or secret.
//   node --test scripts/checks/regressions/cocktail-name-email-only.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import { buildRegistrationDoc, validateRegistrationGroup } from '../../../lib/registration.ts';

const NAME_EMAIL = { firstName: 'Test', surname: 'Person', email: 'p@example.invalid' };
const SYMPOSIUM = {
  title: 'Ms', firstName: 'Test', surname: 'Person', preferredName: 'T', email: 'p@example.invalid',
  mobile: '+27821234567', country: 'South Africa', province: 'Western Cape',
  societies: ['Cape Orchid Society'], attending: 'SAOC Symposium Normal Ticket',
  judgeAccredited: 'No', judgeOrganisation: 'Not applicable', judgeAvailable: 'No', judgeDate: 'None',
  judgeCommunication: 'No', judgeForum: 'No', dietary: 'None', dietaryOther: null, sameAsAttendee1: [],
};

test('cocktail with name and email only passes, for every attendee', () => {
  const result = validateRegistrationGroup([NAME_EMAIL, { ...NAME_EMAIL, email: 'q@example.invalid' }], 'sunset-cocktails-single');
  assert.equal(result.ok, true);
  assert.equal(result.people.length, 2);
  assert.equal(result.people[0].attending, 'Sunset Cocktails');
});

test('cocktail missing email fails', () => {
  const result = validateRegistrationGroup([{ firstName: 'Test', surname: 'Person' }], 'sunset-cocktails-single');
  assert.equal(result.ok, false);
  assert.ok(result.errors['people.0.email']);
});

test('cocktail missing name fails', () => {
  const result = validateRegistrationGroup([{ email: 'p@example.invalid' }], 'sunset-cocktails-single');
  assert.equal(result.ok, false);
  assert.ok(result.errors['people.0.firstName'] && result.errors['people.0.surname']);
});

test('the stored cocktail doc never holds undefined', () => {
  const result = validateRegistrationGroup([NAME_EMAIL], 'sunset-cocktails-single');
  const doc = buildRegistrationDoc(result.people[0]);
  assert.ok(Object.values(doc).every((value) => value !== undefined));
});

test('symposium still requires its full fields', () => {
  assert.equal(validateRegistrationGroup([SYMPOSIUM], 'saoc-symposium').ok, true);
  const result = validateRegistrationGroup([NAME_EMAIL], 'saoc-symposium');
  assert.equal(result.ok, false);
  for (const field of ['title', 'mobile', 'country', 'societies', 'dietary']) {
    assert.ok(result.errors[`people.0.${field}`], field);
  }
});
