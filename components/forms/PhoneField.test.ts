import assert from 'node:assert/strict';
import test from 'node:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { PhoneField } from './PhoneField';

// Chrome makes a scrollable box (the picker's overflow-auto list) a keyboard tab stop when it
// holds no focusable child. Tab from the country-code box then landed on the list, which closed
// on blur and dropped focus to the page body for one press (round 2, G4). The list must be
// reachable by pointer and by aria-activedescendant only, never by Tab.
function renderPhone(): string {
  return renderToStaticMarkup(
    createElement(PhoneField, {
      id: 'phone',
      name: 'phone',
      value: '',
      onChange: () => {},
      disabled: false,
      inputClass: 'w-full',
    }),
  );
}

test('phone field: the country-code list is not a tab stop', () => {
  const html = renderPhone();
  const listbox = html.match(/<ul\b[^>]*role="listbox"[^>]*>/);
  assert.ok(listbox, 'no listbox rendered');
  assert.match(listbox[0], /tabindex="-1"/);
});

test('phone field: the only natural tab stops are the country code and the number box', () => {
  const html = renderPhone();
  const tags = html.match(/<(?:input|button|select|textarea|a|ul)\b[^>]*>/g) ?? [];
  const stops = tags.filter((tag) => !/tabindex="-1"/.test(tag) && !/^<ul\b/.test(tag));
  assert.equal(stops.length, 2);
  assert.match(stops[0], /id="phone-country-code"/);
  assert.match(stops[1], /id="phone"/);
  const scrollers = tags.filter((tag) => /^<ul\b/.test(tag) && !/tabindex="-1"/.test(tag));
  assert.deepEqual(scrollers, []);
});
