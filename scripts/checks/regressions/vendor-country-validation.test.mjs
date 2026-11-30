// Regression test: the vendor registration form's Country of business registration is a
// dropdown over the ISO 3166-1 short names (lib/countries.ts), and the server accepts only
// those exact values. Brad, 30 Nov 2026 (testing with Lee-Ann). No network, Firestore or
// secret is touched.
//   npx tsx --test scripts/checks/regressions/vendor-country-validation.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COUNTRIES,
  filterCountries,
  isKnownCountry,
} from '../../../lib/countries.ts';
import { validateVendorSubmissionInput } from '../../../lib/vendor-submissions.ts';

const ISO_3166_1_ENTRY_COUNT = 249;

function countryErrors(record) {
  return validateVendorSubmissionInput(record).errors.filter((e) =>
    e.startsWith('countryOfBusinessRegistration'),
  );
}

test('the list holds all 249 ISO 3166-1 entries, unique, with South Africa present', () => {
  assert.equal(COUNTRIES.length, ISO_3166_1_ENTRY_COUNT);
  assert.equal(new Set(COUNTRIES).size, ISO_3166_1_ENTRY_COUNT);
  assert.ok(COUNTRIES.includes('South Africa'));
});

test('the server accepts every value on the list', () => {
  for (const name of COUNTRIES) {
    assert.deepEqual(countryErrors({ countryOfBusinessRegistration: name }), [], name);
  }
});

test('the server accepts an omitted or empty country (the field stays optional)', () => {
  assert.deepEqual(countryErrors({}), []);
  assert.deepEqual(countryErrors({ countryOfBusinessRegistration: '' }), []);
});

test('the server rejects anything not on the list', () => {
  for (const bad of ['Narnia', 'south africa', 'South Africa ', 'RSA', 'ZA', 'Sou']) {
    assert.equal(isKnownCountry(bad), false, bad);
    assert.equal(countryErrors({ countryOfBusinessRegistration: bad }).length, 1, bad);
  }
});

test('the server rejects a non-string country', () => {
  assert.ok(countryErrors({ countryOfBusinessRegistration: 27 }).length >= 1);
});

test('typing "sou" lists South Africa first; accents and case are ignored', () => {
  const matches = filterCountries('sou');
  assert.equal(matches[0], 'South Africa');
  assert.ok(matches.includes('South Sudan'));
  assert.ok(filterCountries('TURKIYE').includes('Türkiye'));
  assert.ok(filterCountries('cote').includes("Côte d'Ivoire"));
  assert.equal(filterCountries('').length, ISO_3166_1_ENTRY_COUNT);
  assert.equal(filterCountries('zzzz').length, 0);
});

test('unfiltered, South Africa is first and the rest follow A-Z', async () => {
  const { COUNTRIES_DISPLAY_ORDER } = await import('../../../lib/countries.ts');
  assert.equal(COUNTRIES_DISPLAY_ORDER[0], 'South Africa');
  assert.equal(COUNTRIES_DISPLAY_ORDER.length, COUNTRIES.length);
  assert.deepEqual(COUNTRIES_DISPLAY_ORDER.slice(1), COUNTRIES.filter((c) => c !== 'South Africa'));
  assert.equal(filterCountries('')[0], 'South Africa');
});

test('Enter never overwrites a chosen country, and an empty field has no highlighted option', async () => {
  const { COUNTRIES_DISPLAY_ORDER, enterChoice, initialActiveIndex } = await import('../../../lib/countries.ts');
  const zimbabwe = initialActiveIndex('Zimbabwe');
  assert.equal(COUNTRIES_DISPLAY_ORDER[zimbabwe], 'Zimbabwe');
  assert.equal(enterChoice(COUNTRIES_DISPLAY_ORDER, zimbabwe), 'Zimbabwe');
  assert.equal(initialActiveIndex(''), -1);
  assert.equal(enterChoice(COUNTRIES_DISPLAY_ORDER, initialActiveIndex('')), undefined);
});
