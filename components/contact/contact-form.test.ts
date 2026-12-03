import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { act, createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { SuggestionForm } from '../members/SuggestionForm';
import { ContactForm } from './ContactForm';

// round2 BUG 21: the contact form's email test and length limits match the server's, and the
// suggestion form moves focus to its success message.

const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Event'] as const;

function tagFor(html: string, id: string): string {
  const found = (html.match(/<(?:input|textarea)\b[^>]*>/g) ?? []).find((tag) => tag.includes(`id="${id}"`));
  assert.ok(found, `no field ${id}`);
  return found;
}

test('contact form: name, subject and message carry the server limits as maxLength', () => {
  const html = renderToStaticMarkup(createElement(ContactForm, {}));
  assert.match(tagFor(html, 'cf-name'), /maxLength="100"/);
  assert.match(tagFor(html, 'cf-subject'), /maxLength="200"/);
  assert.match(tagFor(html, 'cf-message'), /maxLength="5000"/);
});

async function withDom(
  element: ReactElement,
  run: (container: Element, dom: JSDOM, fetchCalls: () => number) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ success: true }), { status: 201 });
  };
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    await run(container, dom, () => calls);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
}

async function typeInto(dom: JSDOM, container: Element, id: string, value: string): Promise<void> {
  const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`);
  assert.ok(field, `no field ${id}`);
  const proto = field.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}

async function submit(dom: JSDOM, container: Element): Promise<void> {
  await act(async () => {
    const form = container.querySelector('form');
    assert.ok(form);
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
}

test('contact form: an address the server refuses is refused in the browser too', async () => {
  await withDom(createElement(ContactForm, {}), async (container, dom, fetchCalls) => {
    await typeInto(dom, container, 'cf-name', 'Pat');
    await typeInto(dom, container, 'cf-email', 'a@b.co,c.co');
    await typeInto(dom, container, 'cf-subject', 'Hello');
    await typeInto(dom, container, 'cf-message', 'A message that is long enough.');
    await submit(dom, container);
    assert.match(container.textContent ?? '', /Enter a valid email/);
    assert.equal(fetchCalls(), 0);
  });
});

test('suggestion form: success moves focus to the thank-you heading inside a live region', async () => {
  await withDom(createElement(SuggestionForm, {}), async (container, dom, fetchCalls) => {
    await typeInto(dom, container, 'msf-name', 'Pat');
    await typeInto(dom, container, 'msf-email', 'pat@example.com');
    await typeInto(dom, container, 'msf-message', 'A suggestion that is long enough.');
    await submit(dom, container);
    assert.equal(fetchCalls(), 1);
    const heading = container.querySelector('h3');
    assert.ok(heading);
    assert.equal(dom.window.document.activeElement, heading);
    assert.ok(heading.closest('[role="status"]'), 'heading sits in a live region');
  });
});
