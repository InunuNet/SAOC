import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';

import { NewsletterSignup } from './NewsletterSignup';

// Brad, 4 Dec 2026: at least one topic is always ticked on the sign-up form. The real checked
// state must change (it is what screen readers read), and nothing is disabled.

const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'self'] as const;

type Site = 'saoc' | 'nos';

async function withSignup(site: Site, run: (boxes: HTMLInputElement[], dom: JSDOM) => Promise<void>): Promise<void> {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(NewsletterSignup, {
          site,
          showCopyGap: false,
          source: site === 'nos' ? 'nos-footer' : 'saoc-footer',
          emailLabel: 'Email',
          placeholder: '',
          submitLabel: 'Sign up',
          inputId: 'nl-email',
        }),
      ),
    );
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="topics"]'));
    await run(boxes, dom);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
}

function state(boxes: HTMLInputElement[]): Record<string, boolean> {
  return Object.fromEntries(boxes.map((box) => [box.value, box.checked]));
}

async function press(box: HTMLInputElement): Promise<void> {
  // A click is what the browser dispatches for a mouse press and for Space on a focused checkbox.
  await act(async () => box.click());
}

function boxFor(boxes: HTMLInputElement[], topic: string): HTMLInputElement {
  const found = boxes.find((box) => box.value === topic);
  assert.ok(found, `no ${topic} checkbox`);
  return found;
}

test('sign-up: two native topic checkboxes, own topic ticked, none disabled', async () => {
  await withSignup('saoc', async (boxes) => {
    assert.equal(boxes.length, 2);
    assert.deepEqual(state(boxes), { saoc: true, nos: false });
    assert.ok(boxes.every((box) => !box.disabled));
  });
  await withSignup('nos', async (boxes) => {
    assert.deepEqual(state(boxes), { nos: true, saoc: false });
  });
});

test('sign-up: unticking the only ticked SAOC box ticks the NOS box', async () => {
  await withSignup('saoc', async (boxes) => {
    await press(boxFor(boxes, 'saoc'));
    assert.deepEqual(state(boxes), { saoc: false, nos: true });
    assert.ok(boxes.every((box) => !box.disabled));
  });
});

test('sign-up: unticking the only ticked NOS box ticks the SAOC box', async () => {
  await withSignup('nos', async (boxes) => {
    await press(boxFor(boxes, 'nos'));
    assert.deepEqual(state(boxes), { nos: false, saoc: true });
  });
});

test('sign-up: both ticked is allowed, and unticking one then simply unticks it', async () => {
  await withSignup('saoc', async (boxes) => {
    await press(boxFor(boxes, 'nos'));
    assert.deepEqual(state(boxes), { saoc: true, nos: true });
    await press(boxFor(boxes, 'saoc'));
    assert.deepEqual(state(boxes), { saoc: false, nos: true });
  });
});

test('sign-up: a focused checkbox toggled from the keyboard keeps the rule and keeps focus', async () => {
  await withSignup('saoc', async (boxes, dom) => {
    const saoc = boxFor(boxes, 'saoc');
    saoc.focus();
    assert.equal(dom.window.document.activeElement, saoc);
    await press(saoc);
    assert.deepEqual(state(boxes), { saoc: false, nos: true });
    assert.equal(dom.window.document.activeElement, saoc);
  });
});
