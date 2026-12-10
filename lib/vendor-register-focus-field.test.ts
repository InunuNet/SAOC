import assert from 'node:assert/strict';
import { test } from 'node:test';

import { focusVendorRegisterField, vendorRegisterFieldElementId } from './vendor-register-focus-field';

interface FakeElement {
  matches(selector: string): boolean;
  querySelector(selector: string): FakeElement | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  scrollIntoView(): void;
  focus(): void;
}

function fakeElement(isFocusable: boolean, inner: FakeElement | null, log: string[], name: string) {
  const element: FakeElement = {
    matches: () => isFocusable,
    querySelector: () => inner,
    hasAttribute: () => false,
    setAttribute: () => undefined,
    scrollIntoView: () => undefined,
    focus: () => {
      log.push(name);
    },
  };
  return element;
}

function docWith(elements: Record<string, FakeElement>): Document {
  // A minimal stand-in for the one Document method the helper calls.
  return { getElementById: (id: string) => elements[id] ?? null } as unknown as Document;
}

test('the element id is the form id for the key', () => {
  assert.equal(vendorRegisterFieldElementId('businessName'), 'vendor-register-businessName');
});

test('a focusable field itself takes focus', () => {
  const log: string[] = [];
  const doc = docWith({ 'vendor-register-businessName': fakeElement(true, null, log, 'input') });
  assert.equal(focusVendorRegisterField('businessName', doc), true);
  assert.deepEqual(log, ['input']);
});

test('a group moves focus to its first control', () => {
  const log: string[] = [];
  const inner = fakeElement(true, null, log, 'first-radio');
  const doc = docWith({ 'vendor-register-boothSize': fakeElement(false, inner, log, 'group') });
  assert.equal(focusVendorRegisterField('boothSize', doc), true);
  assert.deepEqual(log, ['first-radio']);
});

test('a missing element returns false so the anchor jump still runs', () => {
  assert.equal(focusVendorRegisterField('nope', docWith({})), false);
});
