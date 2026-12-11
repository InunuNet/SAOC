import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';

import { NewsletterSignup } from '../newsletter/NewsletterSignup';
import { VendorRegistrationCodeEntryForm } from './VendorRegistrationCodeEntryForm';
import { VendorStandPaymentForm } from './VendorStandPaymentForm';

// renderToStaticMarkup uses the server snapshot, i.e. exactly what the browser shows before
// React hydrates.

// next/navigation's useRouter throws outside an app router, so render under a stub one.
const noop = () => {};
const stubRouter = {
  back: noop,
  forward: noop,
  refresh: noop,
  push: noop,
  replace: noop,
  prefetch: noop,
  bfcacheId: 'test',
};

function tagContaining(html: string, needle: string): string {
  const tags = html.match(/<(?:button|input|form)\b[^>]*>/g) ?? [];
  const found = tags.find((tag) => tag.includes(needle));
  assert.ok(found, `no tag containing ${needle}`);
  return found;
}

test('stand payment: Pay Now is disabled before hydration', () => {
  const html = renderToStaticMarkup(
    createElement(VendorStandPaymentForm, { token: 't', businessName: 'Acme' }),
  );
  const button = tagContaining(html, 'type="submit"');
  assert.match(button, /\bdisabled=""/);
  assert.match(html, /Pay Now/);
});

test('stand payment: form posts and has no action, so the token URL is never rewritten', () => {
  const html = renderToStaticMarkup(
    createElement(VendorStandPaymentForm, { token: 't', businessName: 'Acme' }),
  );
  const form = tagContaining(html, '<form');
  assert.match(form, /method="post"/);
  assert.doesNotMatch(form, /\baction=/);
});

test('stand payment: stand size radios are disabled before hydration', () => {
  const html = renderToStaticMarkup(
    createElement(VendorStandPaymentForm, { token: 't', businessName: 'Acme' }),
  );
  const radios = (html.match(/<input\b[^>]*type="radio"[^>]*>/g) ?? []);
  assert.ok(radios.length > 1, 'expected several stand size radios');
  for (const radio of radios) assert.match(radio, /\bdisabled=""/);
});

test('newsletter: email, topics and submit are disabled and the form is aria-busy before hydration', () => {
  const html = renderToStaticMarkup(
    createElement(NewsletterSignup, {
      site: 'saoc',
      source: 'saoc-footer',
      emailLabel: 'Email',
      placeholder: 'you@example.com',
      submitLabel: 'Subscribe',
      inputId: 'nl-email',
    }),
  );
  assert.match(tagContaining(html, 'type="email"'), /\bdisabled=""/);
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
  assert.match(tagContaining(html, '<form'), /aria-busy="true"/);
  const topics = html.match(/<input\b[^>]*type="checkbox"[^>]*>/g) ?? [];
  assert.ok(topics.length > 0);
  for (const topic of topics) assert.match(topic, /\bdisabled=""/);
});

test('code entry: business name, code and submit are disabled before hydration', () => {
  const html = renderToStaticMarkup(
    createElement(AppRouterContext.Provider, { value: stubRouter }, createElement(VendorRegistrationCodeEntryForm, {})),
  );
  assert.match(tagContaining(html, 'code-entry-business-name'), /\bdisabled=""/);
  assert.match(tagContaining(html, 'name="codeId"'), /\bdisabled=""/);
  assert.match(tagContaining(html, 'type="submit"'), /\bdisabled=""/);
});

test('code entry: verify success refreshes the route instead of reloading the document', () => {
  const source = readFileSync(join(__dirname, 'VendorRegistrationCodeEntryForm.tsx'), 'utf8');
  assert.doesNotMatch(source, /location\.reload\(/);
  assert.match(source, /router\.refresh\(\)/);
  assert.match(source, /useTransition\(/);
});

// `self` is read by next/link's idle-callback shim, which the contact link now mounts.
const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'Node', 'Event', 'self'] as const;

test('code entry: refresh that leaves the form mounted shows the error, re-enables inputs and retries', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  // react-dom/client must load after the DOM globals exist.
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  const submit = () =>
    act(async () => {
      const form = container.querySelector('form');
      assert.ok(form);
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });

  try {
    await act(async () => {
      root.render(
        createElement(
          AppRouterContext.Provider,
          { value: stubRouter },
          createElement(VendorRegistrationCodeEntryForm, { initialBusinessName: 'Acme', initialCodeId: '' }),
        ),
      );
    });
    const controls = () => Array.from(container.querySelectorAll('input, button'));
    assert.equal(fetchCalls, 0, 'no code from a link: nothing is checked until the vendor submits');
    assert.ok(controls().every((el) => !(el as HTMLInputElement).disabled), 'enabled once hydrated');

    await submit();
    assert.equal(fetchCalls, 1);
    assert.match(container.textContent ?? '', /Something went wrong\. Please try again\./);
    assert.doesNotMatch(container.textContent ?? '', /Checking…/);
    assert.ok(controls().every((el) => !(el as HTMLInputElement).disabled), 're-enabled for retry');

    await submit();
    assert.equal(fetchCalls, 2, 'retry submits again');
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});

test('code entry: a link carrying name and code checks it once, and a failure leaves the form for a retry', async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = async (_url, init) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ ok: false, error: 'That code is not right.' }), { status: 401 });
  };

  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(
          AppRouterContext.Provider,
          { value: stubRouter },
          createElement(VendorRegistrationCodeEntryForm, { initialBusinessName: 'Acme', initialCodeId: '1234' }),
        ),
      );
    });
    assert.equal(bodies.length, 1, 'one automatic check, not two');
    assert.deepEqual(JSON.parse(bodies[0]), { businessName: 'Acme', codeId: '1234' });
    assert.match(container.textContent ?? '', /That code is not right\./);
    assert.ok(
      Array.from(container.querySelectorAll('input, button')).every((el) => !(el as HTMLInputElement).disabled),
    );
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
});
