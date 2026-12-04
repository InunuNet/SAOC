import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';

import { NewsletterSignup } from './NewsletterSignup';

// Brad, 4 Dec 2026: with no topic ticked (or no email) Subscribe shows a clean validation message
// and sends nothing. The boxes are plain independent checkboxes: unticking never ticks the other.

const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'self'] as const;
const EMAIL_ID = 'nl-email';
const GOOD_EMAIL = 'visitor@example.com';

type Site = 'saoc' | 'nos';

interface Harness {
  dom: JSDOM;
  container: Element;
  boxes: HTMLInputElement[];
  sent: unknown[];
}

interface Options {
  respond?: () => Response;
}

async function withSignup(site: Site, run: (h: Harness) => Promise<void>, options: Options = {}): Promise<void> {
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
    return options.respond ? options.respond() : new Response(JSON.stringify({ success: true }), { status: 200 });
  };
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(NewsletterSignup, {
          site,
          source: site === 'nos' ? 'nos-footer' : 'saoc-footer',
          emailLabel: 'Email',
          placeholder: '',
          submitLabel: 'Sign up',
          inputId: EMAIL_ID,
        }),
      ),
    );
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="topics"]'));
    await run({ dom, container, boxes, sent });
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
}

function state(boxes: HTMLInputElement[]): Record<string, boolean> {
  return Object.fromEntries(boxes.map((box) => [box.value, box.checked]));
}

function boxFor(boxes: HTMLInputElement[], topic: string): HTMLInputElement {
  const found = boxes.find((box) => box.value === topic);
  assert.ok(found, `no ${topic} checkbox`);
  return found;
}

async function press(box: HTMLInputElement): Promise<void> {
  // A click is what the browser dispatches for a mouse press and for Space on a focused checkbox.
  await act(async () => box.click());
}

function emailField(h: Harness): HTMLInputElement {
  const field = h.container.querySelector<HTMLInputElement>(`#${EMAIL_ID}`);
  assert.ok(field, 'no email field');
  return field;
}

async function typeEmail(h: Harness, value: string): Promise<void> {
  const field = emailField(h);
  const setter = Object.getOwnPropertyDescriptor(h.dom.window.HTMLInputElement.prototype, 'value')?.set;
  assert.ok(setter);
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new h.dom.window.Event('input', { bubbles: true }));
  });
}

async function submit(h: Harness): Promise<void> {
  const form = h.container.querySelector('form');
  assert.ok(form, 'no form');
  await act(async () => {
    form.dispatchEvent(new h.dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
}

function alerts(h: Harness): string[] {
  return Array.from(h.container.querySelectorAll('[role="alert"]')).map((node) => node.textContent ?? '');
}

function assertNoPlaceholderWords(h: Harness): void {
  const text = h.container.textContent ?? '';
  assert.doesNotMatch(text, /COPY GAP|placeholder|⚠/i);
}

test('sign-up: two native topic checkboxes, own topic ticked, none disabled', async () => {
  await withSignup('saoc', async ({ boxes }) => {
    assert.equal(boxes.length, 2);
    assert.deepEqual(state(boxes), { saoc: true, nos: false });
    assert.ok(boxes.every((box) => !box.disabled));
  });
  await withSignup('nos', async ({ boxes }) => {
    assert.deepEqual(state(boxes), { nos: true, saoc: false });
  });
});

test('sign-up: unticking a box never changes the other box', async () => {
  await withSignup('saoc', async ({ boxes }) => {
    await press(boxFor(boxes, 'saoc'));
    assert.deepEqual(state(boxes), { saoc: false, nos: false });
    await press(boxFor(boxes, 'nos'));
    assert.deepEqual(state(boxes), { saoc: false, nos: true });
    await press(boxFor(boxes, 'nos'));
    assert.deepEqual(state(boxes), { saoc: false, nos: false });
  });
});

test('sign-up: no topic ticked shows the clean topic message and sends nothing', async () => {
  await withSignup('saoc', async (h) => {
    await typeEmail(h, GOOD_EMAIL);
    await press(boxFor(h.boxes, 'saoc'));
    await submit(h);
    assert.deepEqual(alerts(h), [NEWSLETTER_COPY.topicRequired]);
    assert.equal(NEWSLETTER_COPY.topicRequired, 'Please select at least one newsletter topic.');
    assertNoPlaceholderWords(h);
    assert.equal(h.sent.length, 0);
    assert.equal(emailField(h).value, GOOD_EMAIL);
    const first = h.boxes[0];
    assert.equal(h.dom.window.document.activeElement, first);
    const describedBy = first.getAttribute('aria-describedby');
    assert.ok(describedBy);
    assert.equal(h.container.querySelector(`#${describedBy}`)?.getAttribute('role'), 'alert');
    assert.equal(first.getAttribute('aria-invalid'), 'true');
  });
});

test('sign-up: ticking a box clears the topic message, then the form submits', async () => {
  await withSignup('nos', async (h) => {
    await typeEmail(h, GOOD_EMAIL);
    await press(boxFor(h.boxes, 'nos'));
    await submit(h);
    assert.equal(alerts(h).length, 1);
    await press(boxFor(h.boxes, 'saoc'));
    assert.deepEqual(alerts(h), []);
    await submit(h);
    assert.equal(h.sent.length, 1);
  });
});

test('sign-up: one ticked topic submits with just that topic', async () => {
  await withSignup('saoc', async (h) => {
    await typeEmail(h, GOOD_EMAIL);
    await submit(h);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.sent[0], { email: GOOD_EMAIL, source: 'saoc-footer', topics: ['saoc'], _hp: '' });
  });
});

test('sign-up: both topics ticked submits with both', async () => {
  await withSignup('saoc', async (h) => {
    await typeEmail(h, GOOD_EMAIL);
    await press(boxFor(h.boxes, 'nos'));
    await submit(h);
    assert.equal(h.sent.length, 1);
    assert.deepEqual((h.sent[0] as { topics: string[] }).topics.slice().sort(), ['nos', 'saoc']);
  });
});

test('sign-up: empty email shows "Please insert your email." and sends nothing', async () => {
  await withSignup('saoc', async (h) => {
    await submit(h);
    assert.equal(h.container.textContent?.includes(NEWSLETTER_COPY.emailRequired), true);
    assert.equal(NEWSLETTER_COPY.emailRequired, 'Please insert your email.');
    assertNoPlaceholderWords(h);
    assert.equal(h.sent.length, 0);
    assert.equal(h.dom.window.document.activeElement, emailField(h));
    assert.equal(emailField(h).getAttribute('aria-invalid'), 'true');
    assert.ok(emailField(h).getAttribute('aria-describedby'));
  });
});

test('sign-up: a malformed email shows the valid-address message and keeps what was typed', async () => {
  await withSignup('saoc', async (h) => {
    await typeEmail(h, 'not-an-email');
    await submit(h);
    assert.equal(h.container.textContent?.includes('Please insert a valid email address.'), true);
    assert.equal(NEWSLETTER_COPY.invalidEmail, 'Please insert a valid email address.');
    assert.equal(h.sent.length, 0);
    assert.equal(emailField(h).value, 'not-an-email');
  });
});

test('sign-up: no email and no topic shows both messages, focuses the email, sends nothing', async () => {
  await withSignup('saoc', async (h) => {
    await press(boxFor(h.boxes, 'saoc'));
    await submit(h);
    assert.equal(h.container.textContent?.includes(NEWSLETTER_COPY.emailRequired), true);
    assert.deepEqual(alerts(h), [NEWSLETTER_COPY.topicRequired]);
    assertNoPlaceholderWords(h);
    assert.equal(h.sent.length, 0);
    assert.equal(h.dom.window.document.activeElement, emailField(h));
  });
});

test('sign-up: a keyboard toggle (Space on the focused box) behaves as a plain checkbox', async () => {
  await withSignup('saoc', async (h) => {
    const saoc = boxFor(h.boxes, 'saoc');
    saoc.focus();
    await press(saoc);
    assert.deepEqual(state(h.boxes), { saoc: false, nos: false });
    assert.equal(h.dom.window.document.activeElement, saoc);
  });
});

test('sign-up: a server refusal for topics shows the topic message once', async () => {
  const respond = () =>
    new Response(JSON.stringify({ error: NEWSLETTER_COPY.topicRequired, field: 'topics' }), { status: 400 });
  await withSignup('saoc', async (h) => {
    await typeEmail(h, GOOD_EMAIL);
    await submit(h);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(alerts(h), [NEWSLETTER_COPY.topicRequired]);
    const occurrences = (h.container.textContent ?? '').split(NEWSLETTER_COPY.topicRequired).length - 1;
    assert.equal(occurrences, 1);
  }, { respond });
});

test('sign-up: a server 500 shows the generic message visibly, keeps the email, echoes nothing', async () => {
  const respond = () => new Response('Internal Server Error', { status: 500 });
  await withSignup('saoc', async (h) => {
    await typeEmail(h, GOOD_EMAIL);
    await submit(h);
    assert.equal(h.sent.length, 1);
    const status = h.container.querySelector('[role="status"]');
    assert.equal(status?.textContent, NEWSLETTER_COPY.genericError);
    assert.equal(emailField(h).value, GOOD_EMAIL);
    assert.equal(h.dom.window.document.activeElement, emailField(h));
  }, { respond });
});

test('sign-up: a network failure shows "Something went wrong. Please try again." visibly', async () => {
  await withSignup('saoc', async (h) => {
    h.sent.length = 0;
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    await typeEmail(h, GOOD_EMAIL);
    await submit(h);
    const status = h.container.querySelector('[role="status"]');
    assert.equal(status?.textContent, 'Something went wrong. Please try again.');
    assert.equal(emailField(h).value, GOOD_EMAIL);
    assert.equal((status?.textContent ?? '').includes(GOOD_EMAIL), false);
  });
});

test('sign-up: "+tag@example.com" shows the invalid-address message and sends nothing', async () => {
  await withSignup('saoc', async (h) => {
    await typeEmail(h, '+tag@example.com');
    await submit(h);
    assert.equal(h.container.textContent?.includes(NEWSLETTER_COPY.invalidEmail), true);
    assert.equal(h.sent.length, 0);
    assert.equal(emailField(h).value, '+tag@example.com');
  });
});
