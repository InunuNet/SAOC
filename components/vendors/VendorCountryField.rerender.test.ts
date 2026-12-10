import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement } from 'react';

// Yes/No follows the `value` prop: a draft restored after mount (value changes after the first
// render) must show what will be sent, in both directions.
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

function radio(answer: 'yes' | 'no'): HTMLInputElement {
  const el = doc.getElementById(`${ID}-registered-in-sa-${answer}`);
  assert.ok(el, `no ${answer} radio`);
  return el as HTMLInputElement;
}

test('value changing after mount moves Yes/No and the country list with it', async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorCountryField } = await import('./VendorCountryField');
  const root = createRoot(doc.getElementById('root') as HTMLElement);
  const element = (value: string) =>
    createElement(VendorCountryField, {
      fieldKey: 'countryOfBusinessRegistration',
      label: 'Which country is your business registered in?',
      value,
      onChange: () => undefined,
      disabled: false,
    });

  await act(async () => root.render(element('')));
  assert.equal(radio('yes').checked, true);
  assert.equal(doc.querySelector('[role="combobox"]'), null);

  await act(async () => root.render(element('France')));
  assert.equal(radio('no').checked, true);
  assert.equal(radio('yes').checked, false);
  const input = doc.getElementById(ID) as HTMLInputElement | null;
  assert.ok(input);
  assert.equal(input.value, 'France');

  await act(async () => root.render(element('South Africa')));
  assert.equal(radio('yes').checked, true);
  assert.equal(doc.querySelector('[role="combobox"]'), null);

  await act(async () => root.render(element('')));
  assert.equal(radio('yes').checked, true);
  await act(async () => root.unmount());
});
