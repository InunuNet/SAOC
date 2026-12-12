import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HOSTNAME_EMAIL_PATTERN,
  isHostnameEmail,
  normaliseEmailInput,
} from './single-email-address.ts';
import { buildPlantEntry, validatePlantEntryInput } from './plant-entry.ts';
import { buildVendorRegisterPrefill } from './vendor-register-prefill.ts';

test('a url or path in the domain part is refused', () => {
  for (const bad of ['a@https://evil.example/login', 'a@evil.example/login', 'a@evil.example:8080', 'a@evil:8080.com', 'a@nodot', 'a@-x.com.', 'a@b..com', 'a@b.co,c@d.co', 'a@b.co c@d.co', 'a@b@c.co', 'a@evil.example?x', 'a@evil.example#x']) {
    assert.equal(isHostnameEmail(bad), false, bad);
  }
});

test('ordinary addresses, plus-addressing, unicode and underscore domains pass', () => {
  for (const good of ['x+tag@mail.co.za', 'a+tag@x.co.za', 'lee-ann@saoc.co.za', 'Jo.Smith@Example.COM', 'a_b@sub.domain.org', 'name.surname@gmail.com', 'UPPER@X.CO.ZA', 'jan@bücher.de', 'a@my_host.co.za']) {
    assert.equal(HOSTNAME_EMAIL_PATTERN.test(good), true, good);
  }
});

test('trailing dots and surrounding spaces are normalised before the check and the store', () => {
  assert.equal(normaliseEmailInput('  jane@gmail.com.  '), 'jane@gmail.com');
  assert.equal(normaliseEmailInput('jane@gmail.com...'), 'jane@gmail.com');
  assert.equal(isHostnameEmail('jane@gmail.com.'), true);
});

const PLANT_INPUT = {
  name: 'Jane',
  surname: 'Smith',
  societyName: 'Walker Bay Orchid Society',
  contactCell: '+27821234567',
  email: 'jane@gmail.com.',
  plants: [{ plantName: 'Disa', classNumber: '1', nationalShowJudging: true, saocJudging: false }],
  // `as const` keeps the literal `true` types PlantEntryDraft's accepted flags require.
  accepted: { diseaseRemoval: true, lateEntries: true, collection: true, declaration: true } as const,
};

test('plant entry validates the normalised email and stores it normalised', () => {
  assert.deepEqual(validatePlantEntryInput(PLANT_INPUT).errors.filter((e) => e.startsWith('email')), []);
  const bad = validatePlantEntryInput({ ...PLANT_INPUT, email: 'a@evil.example/login' });
  assert.ok(bad.errors.includes('email must be a valid email address'));
  const stored = buildPlantEntry(PLANT_INPUT, { growerNumber: 1, now: new Date('2027-01-01T00:00:00Z') });
  assert.equal(stored.email, 'jane@gmail.com');
});

test('the vendor prefill normalises an old stored address the same way', () => {
  assert.equal(buildVendorRegisterPrefill({ contactEmail: ' jane@gmail.com. ' }).contactEmail, 'jane@gmail.com');
});
