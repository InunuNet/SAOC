import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement, useState } from 'react';

// Yes/No is derived from the stored value alone: what the control shows is what is submitted.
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

const doc = dom.window.document;
const ID = 'vendor-register-countryOfBusinessRegistration';
let stored = '';

function radio(answer: 'yes' | 'no'): HTMLInputElement {
  const el = doc.getElementById(`${ID}-registered-in-sa-${answer}`);
  assert.ok(el, `no ${answer} radio`);
  return el as HTMLInputElement;
}

async function mount(initial: string) {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorCountryField } = await import('./VendorCountryField');
  const { INITIAL_STATE } = await import('@/lib/vendor-register-form-initial-state');
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  const initialValue = initial === 'default' ? INITIAL_STATE.countryOfBusinessRegistration : initial;
  stored = initialValue;
  function Harness() {
    const [value, setValue] = useState(initialValue);
    return createElement(VendorCountryField, {
      fieldKey: 'countryOfBusinessRegistration',
      label: 'Which country is your business registered in?',
      value,
      onChange: (next: string) => {
        stored = next;
        setValue(next);
      },
      disabled: false,
    });
  }
  await act(async () => root.render(createElement(Harness)));
  return {
    act,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

async function click(act: (fn: () => Promise<void>) => Promise<void>, el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

test('c: a fresh form shows Yes and stores South Africa', async () => {
  const view = await mount('default');
  assert.equal(radio('yes').checked, true);
  assert.equal(stored, 'South Africa');
  assert.equal(doc.querySelector('[role="combobox"]'), null);
  await view.unmount();
});

test('a: No then a reload from the draft shows No and stores empty', async () => {
  const first = await mount('default');
  await click(first.act, radio('no'));
  assert.equal(stored, '');
  assert.equal(radio('no').checked, true);
  assert.ok(doc.getElementById(ID), 'the empty country list is shown');
  await first.unmount();

  const reloaded = await mount(stored);
  assert.equal(radio('no').checked, true);
  assert.equal(radio('yes').checked, false);
  assert.equal(stored, '');
  assert.ok(doc.getElementById(ID));
  await reloaded.unmount();
});

test('b: a restored France, then clearing the combobox, keeps No and stores empty', async () => {
  const view = await mount('France');
  assert.equal(radio('no').checked, true);
  const input = doc.getElementById(ID) as HTMLInputElement | null;
  assert.ok(input);
  assert.equal(input.value, 'France');
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setter);
  await view.act(async () => {
    setter.call(input, '');
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  assert.equal(stored, '');
  assert.equal(radio('no').checked, true);
  assert.equal(radio('yes').checked, false);
  await view.unmount();
});

test('d: from No (empty or France), clicking Yes stores South Africa, and again keeps it', async () => {
  for (const start of ['', 'France']) {
    const view = await mount(start);
    assert.equal(radio('no').checked, true);
    await click(view.act, radio('yes'));
    assert.equal(stored, 'South Africa', `from "${start}"`);
    assert.equal(radio('yes').checked, true);
    assert.equal(doc.querySelector('[role="combobox"]'), null);
    await click(view.act, radio('yes'));
    assert.equal(stored, 'South Africa');
    assert.equal(radio('yes').checked, true);
    await view.unmount();
  }
});

test('e: with France chosen, clicking No again keeps France and No', async () => {
  const view = await mount('France');
  await click(view.act, radio('no'));
  assert.equal(stored, 'France');
  assert.equal(radio('no').checked, true);
  assert.equal((doc.getElementById(ID) as HTMLInputElement).value, 'France');
  await view.unmount();
});

test('f: with France chosen, clicking the No label keeps France', async () => {
  const view = await mount('France');
  const label = radio('no').closest('label');
  assert.ok(label);
  await click(view.act, label as HTMLElement);
  assert.equal(stored, 'France');
  assert.equal(radio('no').checked, true);
  assert.equal((doc.getElementById(ID) as HTMLInputElement).value, 'France');
  await view.unmount();
});

test('a value changing after mount moves Yes/No with it', async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorCountryField } = await import('./VendorCountryField');
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  const element = (value: string) =>
    createElement(VendorCountryField, {
      fieldKey: 'countryOfBusinessRegistration',
      label: 'Which country is your business registered in?',
      value,
      onChange: () => undefined,
      disabled: false,
    });
  await act(async () => root.render(element('South Africa')));
  assert.equal(radio('yes').checked, true);
  await act(async () => root.render(element('France')));
  assert.equal(radio('no').checked, true);
  assert.equal((doc.getElementById(ID) as HTMLInputElement).value, 'France');
  await act(async () => root.render(element('South Africa')));
  assert.equal(radio('yes').checked, true);
  await act(async () => root.unmount());
  host.remove();
});

test('g: typing South Africa, SA or RSA under No is not a match and never flips to Yes', async () => {
  const view = await mount('France');
  const input = doc.getElementById(ID) as HTMLInputElement | null;
  assert.ok(input);
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setter);
  for (const typed of ['South Africa', 'SA', 'RSA', 'Republic of South Africa']) {
    await view.act(async () => {
      setter.call(input, typed);
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await view.act(async () => {
      input.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
      input.dispatchEvent(new dom.window.FocusEvent('blur'));
    });
    assert.match(doc.body.textContent ?? '', /Choose a country from the list\./, typed);
    assert.equal(radio('no').checked, true, typed);
    assert.notEqual(stored, 'South Africa', typed);
  }
  await view.unmount();
});
