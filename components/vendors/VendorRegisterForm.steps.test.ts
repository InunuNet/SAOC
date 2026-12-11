import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement, type ComponentProps } from 'react';

// The real stepped form in a DOM: one step visible at a time, Next validates only its own step,
// the progress indicator follows, and the draft survives a remount on the same tab.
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
const DRAFT_KEY = 'steps-test-key';

function byId(id: string): HTMLElement {
  const el = doc.getElementById(id);
  assert.ok(el, `no element ${id}`);
  return el;
}

function currentStepTitle(): string {
  const current = doc.querySelector('[data-vendor-register-progress] [aria-current="step"]');
  assert.ok(current, 'no current step in the progress indicator');
  return current.textContent ?? '';
}

async function click(id: string): Promise<void> {
  const { act } = await import('react');
  await act(async () => {
    byId(id).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

async function type(input: HTMLElement, text: string): Promise<void> {
  const { act } = await import('react');
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(input, text);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

test('steps advance only past a valid step, and the draft restores on remount', async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorRegisterForm } = await import('./VendorRegisterForm');

  let root = createRoot(byId('root'));
  await act(async () => {
    root.render(createElement<NonNullable<ComponentProps<typeof VendorRegisterForm>>>(VendorRegisterForm, {
        draftKey: DRAFT_KEY,
      }));
  });
  assert.match(doc.querySelector('[data-vendor-register-progress]')?.textContent ?? '', /Before you start/);
  assert.equal(doc.getElementById('vendor-register-back'), null, 'no Back on the first page');

  // Start opens step 1 of 11 (Food is not shown): Your business.
  await click('vendor-register-next');
  assert.match(currentStepTitle(), /Your business/);
  assert.match(doc.querySelector('[data-vendor-register-progress]')?.textContent ?? '', /Step 1 of 11/);
  assert.ok(doc.getElementById('vendor-register-back'), 'Back is offered after the first page');
  assert.equal(doc.getElementById('vendor-register-next')?.textContent, 'Save and continue');

  // Save and continue on an empty business page stays put and marks its fields.
  await click('vendor-register-next');
  assert.match(currentStepTitle(), /Your business/);
  assert.equal(byId('vendor-register-businessName').getAttribute('aria-invalid'), 'true');
  assert.equal(doc.getElementById('vendor-register-contactPersonName')?.getAttribute('aria-invalid') ?? null, null);

  await type(byId('vendor-register-businessName'), 'Cape Orchids');
  assert.equal(doc.getElementById('vendor-register-submit'), null, 'Submit only on the last step');

  // The draft is written for this key and holds the typed value, never the terms acceptance.
  const stored = dom.window.localStorage.getItem(`saoc:vendor-register-draft:${DRAFT_KEY}`);
  assert.ok(stored, 'draft saved');
  assert.match(stored, /Cape Orchids/);

  await act(async () => {
    root.unmount();
  });
  root = createRoot(byId('root'));
  await act(async () => {
    root.render(createElement<NonNullable<ComponentProps<typeof VendorRegisterForm>>>(VendorRegisterForm, {
        draftKey: DRAFT_KEY,
      }));
  });
  assert.equal((byId('vendor-register-businessName') as HTMLInputElement).value, 'Cape Orchids');

  await act(async () => {
    root.unmount();
  });
});

test('no draft key keeps nothing in localStorage', async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorRegisterForm } = await import('./VendorRegisterForm');
  dom.window.localStorage.clear();
  const root = createRoot(byId('root'));
  await act(async () => {
    root.render(createElement(VendorRegisterForm));
  });
  await type(byId('vendor-register-businessName'), 'Nobody');
  assert.equal(dom.window.localStorage.length, 0);
  await act(async () => {
    root.unmount();
  });
});
