import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement } from 'react';

// The real registration form in a DOM: submit empty (client validation reports the fields, no
// network), then edit the field and check its mark goes. The form is paged, so Enter is Next.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = dom.window;
globals.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globals.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.matchMedia = (() => ({ matches: false })) as unknown as typeof dom.window.matchMedia;

const doc = dom.window.document;

function byId(id: string): HTMLElement {
  const el = doc.getElementById(id);
  assert.ok(el, `no element ${id}`);
  return el;
}

async function type(input: HTMLElement, text: string): Promise<void> {
  const { act } = await import('react');
  const setter = Object.getOwnPropertyDescriptor(
    input instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype,
    'value',
  )?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(input, text);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

test('editing a reported field clears its mark at once; other marks stay until resubmit', async () => {
  // Imported after the DOM globals exist.
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorRegisterForm } = await import('./VendorRegisterForm');
  const root = createRoot(byId('root'));
  await act(async () => {
    root.render(createElement(VendorRegisterForm));
  });
  const form = doc.querySelector('form');
  assert.ok(form);
  // Enter on a page is Next: the welcome page moves on, then the business page reports.
  for (let page = 0; page < 2; page += 1) {
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  const name = byId('vendor-register-businessName');
  assert.equal(name.getAttribute('aria-invalid'), 'true');
  assert.ok(doc.getElementById('vendor-register-businessName-error'));

  await type(name, 'Cape Orchids');

  const edited = byId('vendor-register-businessName');
  assert.equal(edited.getAttribute('aria-invalid'), null);
  assert.equal(edited.getAttribute('aria-describedby'), null);
  assert.equal(doc.getElementById('vendor-register-businessName-error'), null);

  // Next moves to the address page, where the next empty required field is reported on its own.
  for (let page = 0; page < 2; page += 1) {
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
  }
  const address = byId('vendor-register-physicalAddressStreet');
  assert.equal(address.getAttribute('aria-invalid'), 'true');
  await type(address, '1 Orchid Lane');
  assert.equal(byId('vendor-register-physicalAddressStreet').getAttribute('aria-invalid'), null);
  assert.equal(doc.getElementById('vendor-register-physicalAddressStreet-error'), null);

  await act(async () => {
    root.unmount();
  });
});
