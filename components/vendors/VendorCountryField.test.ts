import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { INITIAL_STATE } from '@/lib/vendor-register-form-initial-state';
import {
  COUNTRY_NOT_IN_LIST_MESSAGE,
  resolveCountryAlias,
  VendorCountryField,
} from './VendorCountryField';

function render(value: string): string {
  return renderToStaticMarkup(
    createElement(VendorCountryField, {
      fieldKey: 'countryOfBusinessRegistration',
      label: 'Which country is your business registered in?',
      value,
      onChange: () => undefined,
      disabled: false,
    }),
  );
}

test('a new registration starts on South Africa with Yes selected and no country list', () => {
  assert.equal(INITIAL_STATE.countryOfBusinessRegistration, 'South Africa');
  const html = render(INITIAL_STATE.countryOfBusinessRegistration);
  assert.match(html, /Is your business registered in South Africa\?/);
  assert.match(html, /id="vendor-register-countryOfBusinessRegistration-registered-in-sa-yes"[^>]*checked/);
  assert.doesNotMatch(html, /role="combobox"/);
});

test('another country opens on No and shows the list with that country', () => {
  const html = render('France');
  assert.match(html, /id="vendor-register-countryOfBusinessRegistration-registered-in-sa-no"[^>]*checked/);
  assert.match(html, /role="combobox"/);
  assert.match(html, /value="France"/);
});

test('SA, RSA and Republic of South Africa are accepted as South Africa', () => {
  for (const typed of ['SA', 'rsa', ' R.S.A ', 'Republic of South Africa', 'republic  of south africa']) {
    assert.equal(resolveCountryAlias(typed), 'South Africa', typed);
  }
  assert.equal(resolveCountryAlias('Souf Africa'), undefined);
  assert.equal(resolveCountryAlias(''), undefined);
});

test('the not-in-list message is the agreed wording', () => {
  assert.equal(COUNTRY_NOT_IN_LIST_MESSAGE, 'Choose a country from the list.');
});
