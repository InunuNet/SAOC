import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement, type FunctionComponent } from 'react';

// The real registration form on the Address page: country text that matches no country must
// clear the saved country and stop Next until a country is picked from the list or Yes is chosen.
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
const COUNTRY_ID = 'vendor-register-countryOfBusinessRegistration';
const DRAFT_KEY = 'country-block-test';
const ADDRESS_STEP = 2;
const MESSAGE = /Choose a country from the list\./;

function byId(id: string): HTMLElement {
  const el = doc.getElementById(id);
  assert.ok(el, `no element ${id}`);
  return el;
}

async function mountAddressPage(country: string, step = ADDRESS_STEP) {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { INITIAL_STATE } = await import('@/lib/vendor-register-form-initial-state');
  const { saveVendorRegisterDraft } = await import('@/lib/vendor-register-draft');
  const { VendorRegisterForm } = await import('./VendorRegisterForm');
  const state = {
    ...INITIAL_STATE,
    businessName: 'Orchid Co',
    physicalAddressParts: { ...INITIAL_STATE.physicalAddressParts, street: '1 Orchid Road', city: 'Stellenbosch', postalCode: '7600' },
    countryOfBusinessRegistration: country,
  };
  saveVendorRegisterDraft(dom.window.localStorage, DRAFT_KEY, { step, state });
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(VendorRegisterForm as FunctionComponent<{ draftKey: string }>, { draftKey: DRAFT_KEY }));
  });
  return {
    act,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

type Act = (fn: () => Promise<void>) => Promise<void>;

async function typeAndLeave(act: Act, text: string) {
  const input = byId(COUNTRY_ID) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setter);
  await act(async () => {
    input.focus();
    setter.call(input, text);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
    input.dispatchEvent(new dom.window.FocusEvent('blur'));
  });
}

async function clickNext(act: Act) {
  const next = byId('vendor-register-next');
  await act(async () => {
    next.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

async function click(act: Act, el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function savedCountry(): string {
  const raw = dom.window.localStorage.getItem(`saoc:vendor-register-draft:${DRAFT_KEY}`);
  assert.ok(raw);
  return (JSON.parse(raw) as { state: { countryOfBusinessRegistration: string } }).state
    .countryOfBusinessRegistration;
}

const onAddressPage = () => /Step 2 of 11/.test(doc.body.textContent ?? '');

for (const typed of ['Germ', 'SA', 'RSA', 'South Africa']) {
  test(`a/b: "${typed}" typed under No with France saved clears the saved country and blocks Next`, async () => {
    const view = await mountAddressPage('France');
    assert.ok(onAddressPage());
    await typeAndLeave(view.act, typed);
    assert.equal(savedCountry(), '', 'saved country must not keep France');
    assert.equal((byId(COUNTRY_ID) as HTMLInputElement).value, typed);
    assert.match(doc.body.textContent ?? '', MESSAGE);
    await clickNext(view.act);
    assert.ok(onAddressPage(), 'Next must be refused');
    assert.equal(doc.activeElement, byId(COUNTRY_ID), 'the country field takes focus');
    assert.match(doc.body.textContent ?? '', MESSAGE);
    await view.unmount();
  });
}

test('c: picking Germany from the list after unmatched text saves Germany and Next goes on', async () => {
  const view = await mountAddressPage('France');
  await typeAndLeave(view.act, 'Germ');
  const input = byId(COUNTRY_ID) as HTMLInputElement;
  await view.act(async () => {
    input.focus();
    input.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  const option = [...doc.querySelectorAll('[role="option"]')].find((o) => o.textContent === 'Germany');
  assert.ok(option, 'Germany is offered');
  await click(view.act, option as HTMLElement);
  assert.equal(savedCountry(), 'Germany');
  await clickNext(view.act);
  assert.equal(onAddressPage(), false, `Next is allowed: ${doc.body.textContent?.slice(0, 600)}`);
  await view.unmount();
});

test('d: choosing Yes while the text is unmatched saves South Africa and Next goes on', async () => {
  const view = await mountAddressPage('France');
  await typeAndLeave(view.act, 'Germ');
  await click(view.act, byId(`${COUNTRY_ID}-registered-in-sa-yes`));
  assert.equal(savedCountry(), 'South Africa');
  await clickNext(view.act);
  assert.equal(onAddressPage(), false, `Next is allowed: ${doc.body.textContent?.slice(0, 600)}`);
  await view.unmount();
});

const noMessage = () => assert.doesNotMatch(doc.body.textContent ?? '', MESSAGE);
const stepText = (n: number) => new RegExp(`Step ${n} of 11`).test(doc.body.textContent ?? '');

test('e: unmatched text, then Back: Next on Business works and Address is clean', async () => {
  const view = await mountAddressPage('France');
  await typeAndLeave(view.act, 'Germ');
  await click(view.act, byId('vendor-register-back'));
  assert.ok(stepText(1), 'Back reached Business');
  await clickNext(view.act);
  assert.ok(onAddressPage(), `Next on Business must move on: ${doc.body.textContent?.slice(0, 300)}`);
  noMessage();
  assert.equal((byId(COUNTRY_ID) as HTMLInputElement).value, '', 'empty box under No');
  assert.equal(savedCountry(), '');
  await view.unmount();
});

test('f: from a Change link, unmatched text, Back to Check: no message, no stuck block', async () => {
  const CHECK_INDEX = 11;
  const CHECK = 10;
  const view = await mountAddressPage('France', CHECK_INDEX);
  assert.ok(stepText(CHECK), `opened on Check: ${doc.body.textContent?.slice(0, 200)}`);
  const change = [...doc.querySelectorAll('button')].find((b) =>
    /^Change .*address/i.test(b.getAttribute('aria-label') ?? ''),
  );
  assert.ok(change, 'a Change button for the address page');
  await click(view.act, change as HTMLElement);
  assert.ok(onAddressPage(), 'Change opened Address');
  await typeAndLeave(view.act, 'Germ');
  await click(view.act, byId('vendor-register-back'));
  assert.ok(stepText(CHECK), 'Back returned to Check');
  await click(view.act, change as HTMLElement);
  noMessage();
  assert.equal((byId(COUNTRY_ID) as HTMLInputElement).value, '');
  await clickNext(view.act);
  assert.equal(onAddressPage(), false, 'Next on Address is allowed again');
  await view.unmount();
});

test('h: Escape after unmatched text clears the message and the block', async () => {
  const view = await mountAddressPage('France');
  await typeAndLeave(view.act, 'Germ');
  const input = byId(COUNTRY_ID) as HTMLInputElement;
  await view.act(async () => {
    input.focus();
    input.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  });
  await view.act(async () => {
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  noMessage();
  assert.equal((byId(COUNTRY_ID) as HTMLInputElement).value, '');
  await clickNext(view.act);
  assert.equal(onAddressPage(), false, `Next allowed with an empty box under No: ${doc.body.textContent?.slice(0, 900)} active=${doc.activeElement?.id}`);
  await view.unmount();
});
