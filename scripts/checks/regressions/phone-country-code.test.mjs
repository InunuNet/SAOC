// Regression test: every phone field stores one normalised "+<dial><digits>" value (E.164) and
// every server validator accepts only that form. Brad, 30 Nov 2026: add the country code to every
// phone field. No network, Firestore or secret is touched.
//   node --test scripts/checks/regressions/phone-country-code.test.mjs   (plain node, as CI runs it)
import assert from 'node:assert/strict';
import test from 'node:test';

import { COUNTRIES } from '../../../lib/countries.ts';
import { COUNTRIES_WITHOUT_DIAL_CODE, COUNTRY_DIAL_CODES } from '../../../lib/country-dial-codes.ts';
import {
  DEFAULT_DIAL_CODE,
  DEFAULT_DIAL_LABEL,
  DIAL_OPTION_LABELS,
  composePhone,
  dialCodeForLabel,
  dialLabelForCode,
  filterDialOptions,
  interpretTyped,
  isE164Phone,
  isValidPhone,
  normalisePhoneInput,
  splitPhone,
} from '../../../lib/phone.ts';
import './ts-extensionless-resolver.mjs';

const { isValidMobile } = await import('../../../lib/registration.ts');
const { validateSponsorEnquiry } = await import('../../../lib/sponsor-enquiry.ts');
const { validateVendorApplicationInput } = await import('../../../lib/vendor-applications.ts');
const { validateVendorSubmissionInput } = await import('../../../lib/vendor-submissions.ts');

const SA_MOBILE = '+27821234567';
const GOOD_PHONES = [SA_MOBILE, '+447911123456', '+12025550123', '+18761234567'];
const BAD_PHONES = [
  '0821234567',
  '082 123 4567',
  '+27 82 123 4567',
  '0027821234567',
  '27821234567',
  '+0821234567',
  '+2782',
  '+2782123456789012',
  '+27abc1234567',
  '+27(82)1234567',
  '',
  'call me',
];

test('every country has a dial code, or is one of the five uninhabited exceptions', () => {
  for (const name of COUNTRIES) {
    const has = COUNTRY_DIAL_CODES[name] !== undefined;
    assert.equal(has, !COUNTRIES_WITHOUT_DIAL_CODE.includes(name), name);
  }
  for (const name of Object.keys(COUNTRY_DIAL_CODES)) assert.ok(COUNTRIES.includes(name), name);
  for (const dial of Object.values(COUNTRY_DIAL_CODES)) assert.match(dial, /^[1-9]\d{0,3}$/);
});

test('the picker lists South Africa first, the rest A-Z, name and code in each label', () => {
  assert.equal(DIAL_OPTION_LABELS[0], 'South Africa (+27)');
  assert.equal(DIAL_OPTION_LABELS.length, COUNTRIES.length - COUNTRIES_WITHOUT_DIAL_CODE.length);
  assert.equal(dialCodeForLabel('South Africa (+27)'), '27');
  assert.equal(dialCodeForLabel('Narnia (+1)'), undefined);
  assert.equal(dialLabelForCode('27'), 'South Africa (+27)');
  assert.equal(dialLabelForCode('1'), 'United States of America (+1)');
});

test('the picker search matches name or code, prefix matches first', () => {
  assert.equal(filterDialOptions('sou')[0], 'South Africa (+27)');
  assert.ok(filterDialOptions('+44').some((l) => l.startsWith('United Kingdom')));
  assert.ok(filterDialOptions('TURKIYE').includes('Türkiye (+90)'));
  assert.equal(filterDialOptions('').length, DIAL_OPTION_LABELS.length);
  assert.equal(filterDialOptions('zzzz').length, 0);
});

test('normaliser: SA 082..., +27 82..., 0027 82... all give the same value', () => {
  assert.equal(normalisePhoneInput('082 123 4567'), SA_MOBILE);
  assert.equal(normalisePhoneInput('(082) 123-4567'), SA_MOBILE);
  assert.equal(normalisePhoneInput('+27 82 123 4567'), SA_MOBILE);
  assert.equal(normalisePhoneInput('+27 (0) 82 123 4567'), SA_MOBILE);
  assert.equal(normalisePhoneInput('0027 82 123 4567'), SA_MOBILE);
  assert.equal(normalisePhoneInput('+270821234567'), SA_MOBILE);
});

test('normaliser: a UK number keeps its own code and drops the trunk 0', () => {
  assert.equal(normalisePhoneInput('+44 7911 123456'), '+447911123456');
  assert.equal(normalisePhoneInput('0044 7911 123456'), '+447911123456');
  assert.equal(normalisePhoneInput('+44 (0)7911 123456'), '+447911123456');
});

test('normaliser: junk is rejected', () => {
  for (const junk of ['', '   ', 'abc', '08x 123 4567', '+', '+27', '082', '+999 123 4567', '12;34', '+27 82 123 4567 ext 5']) {
    assert.equal(normalisePhoneInput(junk), null, JSON.stringify(junk));
  }
});

test('compose and split round-trip, and the longest dial code wins', () => {
  assert.equal(composePhone('27', '082 123 4567'), SA_MOBILE);
  assert.equal(composePhone('27', ''), '');
  assert.equal(composePhone('27', '(  )'), '');
  assert.deepEqual(splitPhone(SA_MOBILE), { dial: '27', national: '821234567' });
  assert.deepEqual(splitPhone('+18761234567'), { dial: '1876', national: '1234567' });
  assert.equal(splitPhone('082 123 4567'), null);
  assert.deepEqual(interpretTyped('+44 7911 123456', '27'), {
    dial: '44',
    national: '7911123456',
    unknownCode: null,
  });
  assert.deepEqual(interpretTyped('082 123 4567', '27'), {
    dial: '27',
    national: '082 123 4567',
    unknownCode: null,
  });
});

test('isE164Phone accepts + and 8 to 15 digits, nothing else', () => {
  for (const good of GOOD_PHONES) assert.equal(isE164Phone(good), true, good);
  for (const bad of BAD_PHONES) assert.equal(isE164Phone(bad), false, bad);
  assert.equal(isE164Phone(null), false);
  assert.equal(isE164Phone(27821234567), false);
});

test('registration: mobile accepts normalised values only; +27 needs nine digits after it', () => {
  for (const good of GOOD_PHONES) assert.equal(isValidMobile(good), true, good);
  for (const bad of BAD_PHONES) assert.equal(isValidMobile(bad), false, bad);
  assert.equal(isValidMobile('+2782123456'), false);
});

function phoneErrors(validate, record, field) {
  return validate(record).errors.filter((e) => e.startsWith(field));
}

test('vendor register server: contact, alternative and emergency phones', () => {
  for (const field of ['contactCellPhone', 'alternativeContactNumber', 'emergencyContactCellPhone']) {
    for (const good of GOOD_PHONES) {
      assert.deepEqual(phoneErrors(validateVendorSubmissionInput, { [field]: good }, field), [], good);
    }
    for (const bad of BAD_PHONES.filter((b) => b !== '')) {
      assert.ok(phoneErrors(validateVendorSubmissionInput, { [field]: bad }, field).length >= 1, `${field} ${bad}`);
    }
  }
});

test('vendor apply server: contact cell phone', () => {
  for (const good of GOOD_PHONES) {
    assert.deepEqual(phoneErrors(validateVendorApplicationInput, { contactCellPhone: good }, 'contactCellPhone'), [], good);
  }
  for (const bad of BAD_PHONES.filter((b) => b !== '')) {
    assert.ok(phoneErrors(validateVendorApplicationInput, { contactCellPhone: bad }, 'contactCellPhone').length >= 1, bad);
  }
});

test('sponsor enquiry server: phone is optional, and when given must be normalised', () => {
  const base = { contactName: 'A', email: 'a@example.com', message: 'A long enough message.', consent: true };
  const phoneError = (phone) => validateSponsorEnquiry({ ...base, phone }).fieldErrors?.phone;
  assert.equal(phoneError(undefined), undefined);
  assert.equal(phoneError(''), undefined);
  for (const good of GOOD_PHONES) assert.equal(phoneError(good), undefined, good);
  for (const bad of BAD_PHONES.filter((b) => b !== '')) assert.ok(phoneError(bad), bad);
});

test('defaults: the picker starts on South Africa (+27)', () => {
  assert.equal(DEFAULT_DIAL_CODE, '27');
  assert.equal(DEFAULT_DIAL_LABEL, 'South Africa (+27)');
  assert.equal(normalisePhoneInput('0821234567', undefined), SA_MOBILE);
  assert.equal(interpretTyped('0821234567', DEFAULT_DIAL_CODE).dial, '27');
});

test('E.164 length: 8 digits is the shortest, 15 the longest', () => {
  assert.equal(isE164Phone('+1234567'), false);
  assert.equal(isE164Phone('+12345678'), true);
  assert.equal(isE164Phone('+123456789012345'), true);
  assert.equal(isE164Phone('+1234567890123456'), false);
});

test('Italy keeps the leading 0, other countries drop the trunk 0', () => {
  assert.equal(composePhone('39', '06 1234 5678'), '+390612345678');
  assert.equal(normalisePhoneInput('+39 06 1234 5678'), '+390612345678');
  assert.equal(composePhone('44', '020 7946 0958'), '+442079460958');
  assert.equal(composePhone('27', '027 123 4567'), '+27271234567');
});

test('search: an exact dial code ranks first, shared codes show their preferred country', () => {
  const first = (q) => filterDialOptions(q)[0];
  assert.equal(first('+1'), 'United States of America (+1)');
  assert.equal(first('1'), 'United States of America (+1)');
  assert.equal(first('+7'), 'Russian Federation (+7)');
  assert.equal(first('+44'), 'United Kingdom of Great Britain and Northern Ireland (+44)');
  assert.equal(first('+61'), 'Australia (+61)');
  assert.equal(first('27'), 'South Africa (+27)');
  assert.equal(first('+1876'), 'Jamaica (+1876)');
  // Spaces in a digit query are ignored.
  assert.equal(first('+1 684'), 'American Samoa (+1684)');
  assert.deepEqual(filterDialOptions('+1 684'), filterDialOptions('+1684'));
  assert.equal(first(' + 4 4 '), 'United Kingdom of Great Britain and Northern Ireland (+44)');
  // Codes the digits prefix come after the exact code, then names that contain them.
  const plusOne = filterDialOptions('+1');
  assert.ok(plusOne.indexOf('Jamaica (+1876)') > 0);
  assert.ok(plusOne.indexOf('Canada (+1)') < plusOne.indexOf('Jamaica (+1876)'));
});

test('a repeated dial code is stripped on entry and rejected by the shared validator', () => {
  assert.equal(composePhone('27', '27821234567'), SA_MOBILE);
  assert.equal(composePhone('27', '27 82 123 4567'), SA_MOBILE);
  assert.equal(composePhone('1', '1 212 555 0123'), '+12125550123');
  assert.equal(composePhone('1876', '876 555 1234'), '+18765551234');
  assert.equal(composePhone('1876', '1 876 555 1234'), '+18765551234');
  const doubled = ['+2727821234567', '+18768765551234', '+1121255501234'];
  for (const bad of doubled) assert.equal(isValidPhone(bad), false, bad);
  // +1684 (American Samoa) takes 7 digits, never a 10-digit US number; +1 needs exactly 10.
  assert.equal(isValidPhone('+16842125550123'), false);
  assert.equal(isValidPhone('+1212555012'), false);
  assert.equal(isValidPhone('+16845551234'), true);
  assert.equal(isValidPhone('+27271234567'), true);
  assert.equal(isValidPhone('+999123456789'), false);
});

test('a number that merely starts with its dial code digits is never stripped or rejected', () => {
  const real = ['+77011234567', '+919123456789', '+41411234567', '+4849123456', '+5555123456789', '+393912345678'];
  for (const good of real) assert.equal(isValidPhone(good), true, good);
  assert.equal(composePhone('7', '701 123 4567'), '+77011234567');
  assert.equal(composePhone('91', '91234 56789'), '+919123456789');
  assert.equal(composePhone('41', '41 123 45 67'), '+41411234567');
  assert.equal(composePhone('41', '041 123 45 67'), '+41411234567');
  assert.equal(composePhone('48', '48 912 3456'), '+48489123456');
  assert.equal(normalisePhoneInput('+7 701 123 4567'), '+77011234567');
  assert.equal(normalisePhoneInput('+91 91234 56789'), '+919123456789');
});

test('an unknown pasted code is kept, never swapped for the picker code', () => {
  assert.deepEqual(interpretTyped('+999 123', '27'), {
    dial: '27',
    national: '+999 123',
    unknownCode: '+999123',
  });
  assert.equal(interpretTyped('00999 123', '27').unknownCode, '+999123');
  assert.equal(isValidPhone(interpretTyped('+999 123 4567', '27').unknownCode), false);
  assert.equal(interpretTyped('+27 82 123 4567', '44').unknownCode, null);
});

test('all four server paths share the one validator: doubled and unknown codes fail everywhere', () => {
  const base = { contactName: 'A', email: 'a@example.com', message: 'A long enough message.', consent: true };
  for (const bad of ['+2727821234567', '+18768765551234', '+999123456789', '+16842125550123']) {
    assert.equal(isValidMobile(bad), false, bad);
    assert.ok(phoneErrors(validateVendorApplicationInput, { contactCellPhone: bad }, 'contactCellPhone').length >= 1, bad);
    for (const field of ['contactCellPhone', 'alternativeContactNumber', 'emergencyContactCellPhone']) {
      assert.ok(phoneErrors(validateVendorSubmissionInput, { [field]: bad }, field).length >= 1, `${field} ${bad}`);
    }
    assert.ok(validateSponsorEnquiry({ ...base, phone: bad }).fieldErrors?.phone, bad);
  }
});
