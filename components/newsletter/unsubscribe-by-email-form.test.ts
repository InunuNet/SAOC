import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';

import { expectDescribedBy, expectVisibleError } from './expect-visible-error';
import { UnsubscribeByEmailForm } from './UnsubscribeByEmailForm';

// Brad, 4 Dec 2026: Unsubscribe shows the same clean email messages as Subscribe, sending nothing.

const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'self'] as const;

async function withForm(run: (container: Element, dom: JSDOM, sent: unknown[]) => Promise<void>): Promise<void> {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  const originalFetch = globalThis.fetch;
  const sent: unknown[] = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(UnsubscribeByEmailForm, { site: 'saoc' })));
    await run(container, dom, sent);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
}

async function submitWith(container: Element, dom: JSDOM, value: string): Promise<HTMLInputElement> {
  const field = container.querySelector<HTMLInputElement>('#unsubscribe-email');
  assert.ok(field);
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  const form = container.querySelector('form');
  assert.ok(form);
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  return field;
}

const ERROR_CLASS = 'border-[var(--status-error)]';

function expectUnsubscribeError(container: Element, dom: JSDOM, field: HTMLInputElement, text: string): void {
  const form = container.querySelector('form');
  assert.ok(form, 'no form');
  assert.equal(field.getAttribute('aria-invalid'), 'true');
  const target = expectDescribedBy(field, text, form);
  assert.equal(target.getAttribute('role'), 'alert');
  expectVisibleError(target, text, form, ERROR_CLASS);
  assert.equal(dom.window.document.activeElement, field, 'focus is on the email field');
}

test('unsubscribe form: an empty email shows "Please insert your email." and sends nothing', async () => {
  await withForm(async (container, dom, sent) => {
    const field = await submitWith(container, dom, '');
    assert.equal(NEWSLETTER_COPY.emailRequired, 'Please insert your email.');
    expectUnsubscribeError(container, dom, field, NEWSLETTER_COPY.emailRequired);
    assert.equal(sent.length, 0);
  });
});

test('unsubscribe form: a malformed email shows the valid-address message and keeps the text', async () => {
  await withForm(async (container, dom, sent) => {
    const field = await submitWith(container, dom, 'nope');
    expectUnsubscribeError(container, dom, field, NEWSLETTER_COPY.invalidEmail);
    assert.equal(field.value, 'nope');
    assert.equal(sent.length, 0);
  });
});

test('unsubscribe form: a server 500 shows the generic message visibly and keeps the email', async () => {
  await withForm(async (container, dom) => {
    globalThis.fetch = async () => new Response('Internal Server Error', { status: 500 });
    const field = await submitWith(container, dom, 'visitor@example.com');
    expectUnsubscribeError(container, dom, field, NEWSLETTER_COPY.genericError);
    assert.equal(field.value, 'visitor@example.com');
    assert.equal((container.textContent ?? '').includes('visitor@example.com'), false);
  });
});

test('unsubscribe form: a network failure shows the generic message visibly', async () => {
  await withForm(async (container, dom) => {
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    const field = await submitWith(container, dom, 'visitor@example.com');
    expectUnsubscribeError(container, dom, field, NEWSLETTER_COPY.genericError);
  });
});

test('unsubscribe form: "+tag@example.com" shows the invalid-address message and sends nothing', async () => {
  await withForm(async (container, dom, sent) => {
    const field = await submitWith(container, dom, '+tag@example.com');
    expectUnsubscribeError(container, dom, field, NEWSLETTER_COPY.invalidEmail);
    assert.equal(sent.length, 0);
  });
});
