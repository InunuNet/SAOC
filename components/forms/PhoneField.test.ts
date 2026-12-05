import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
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

const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'Node', 'Event'] as const;

// A pointer press on the open list (option, padding or scrollbar) must not take focus from the
// input: the blur closes the list. Pressing a scrollbar closed it before this was guarded.
test('phone field: a mouse press on the open list keeps focus on the input', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
    writable: true,
  });
  // jsdom has no layout, so no scrollIntoView; the list calls it for the highlighted option.
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  // react-dom/client must load after the DOM globals exist.
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(PhoneField, {
          id: 'phone',
          name: 'phone',
          value: '',
          onChange: () => {},
          disabled: false,
          inputClass: 'w-full',
        }),
      );
    });
    const input = container.querySelector<HTMLInputElement>('#phone-country-code');
    assert.ok(input);
    await act(async () => {
      input.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
      input.click();
    });
    const press = (target: Element): boolean => {
      const event = new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const list = container.querySelector('ul[role="listbox"]');
    assert.ok(list);
    assert.equal(press(list), true, 'press on the list itself (padding, scrollbar)');
    const option = container.querySelector('li[role="option"]');
    assert.ok(option, 'list is open with options');
    assert.equal(press(option), true, 'press on an option');
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});
