import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { act, createElement, type ComponentProps } from 'react';

import { NEWSLETTER_COPY } from '@/components/chrome/newsletter-copy';

import { expectDescribedBy, expectVisibleError } from './expect-visible-error';
import { NewsletterSignup } from './NewsletterSignup';

// Brad, 4 Dec 2026: with no topic ticked (or no email) Subscribe shows a clean validation message
// and sends nothing. The boxes are plain independent checkboxes: unticking never ticks the other.

const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Event', 'self'] as const;
const EMAIL_ID = 'nl-email';
const GOOD_EMAIL = 'visitor@example.com';
const TOPIC_ERROR_CLASS = 'border-l-2';

type Site = 'saoc' | 'nos';
type SignupProps = ComponentProps<typeof NewsletterSignup>;

// The class props each footer really passes (components/chrome/Footer.tsx, components/nos-chrome/NosFooter.tsx).
const SAOC_STATUS_CLASS = 'mt-2 font-sans text-[13px] text-ivory/80 empty:hidden';
const SAOC_ERROR_CLASS =
  'mt-2 flex items-start gap-2 border border-[var(--status-error-on-dark)] px-3 py-2 font-sans text-[13px] text-ivory';
const NOS_STATUS_CLASS = 'nf-text nf-signup-status';
const NOS_ERROR_CLASS = 'nf-field-error flex basis-full gap-2 border-l-2 border-error px-4 font-sans text-[14px] text-ivory';

const FOOTER_PROPS: Record<Site, Partial<SignupProps>> = {
  saoc: {
    inputId: EMAIL_ID,
    fieldsClassName: 'flex flex-wrap items-end gap-0',
    labelClassName: 'sr-only',
    statusClassName: SAOC_STATUS_CLASS,
    errorClassName: SAOC_ERROR_CLASS,
    errorIcon: createElement('svg', { 'aria-hidden': 'true', className: 'mt-px size-4 shrink-0' }),
  },
  nos: {
    inputId: EMAIL_ID,
    formId: 'nf-signup',
    fieldsClassName: 'nf-form',
    labelClassName: 'sr-only',
    statusClassName: NOS_STATUS_CLASS,
    errorClassName: NOS_ERROR_CLASS,
    errorBelowField: true,
    unsubscribeWrapClassName: 'nf-legal',
  },
};
const ERROR_CLASS: Record<Site, string> = { saoc: SAOC_ERROR_CLASS, nos: NOS_ERROR_CLASS };

interface Harness {
  dom: JSDOM;
  container: Element;
  form: Element;
  boxes: HTMLInputElement[];
  sent: unknown[];
  errorClass: string;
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
          ...FOOTER_PROPS[site],
          inputId: EMAIL_ID,
        }),
      ),
    );
    const form = container.querySelector('form');
    assert.ok(form, 'no form');
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"][name="topics"]'));
    await run({ dom, container, form, boxes, sent, errorClass: ERROR_CLASS[site] });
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
  await act(async () => {
    h.form.dispatchEvent(new h.dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
}

function alerts(h: Harness): string[] {
  return Array.from(h.container.querySelectorAll('[role="alert"]')).map((node) => node.textContent ?? '');
}

function assertNoPlaceholderWords(h: Harness): void {
  const text = h.container.textContent ?? '';
  assert.doesNotMatch(text, /COPY GAP|placeholder|⚠/i);
}

/** The email message sits in the status region; the field names it and is flagged invalid. */
function expectEmailError(h: Harness, text: string): void {
  const field = emailField(h);
  assert.equal(field.getAttribute('aria-invalid'), 'true');
  const target = expectDescribedBy(field, text, h.form);
  expectVisibleError(target, text, h.form, h.errorClass);
  assert.equal(h.dom.window.document.activeElement, field, 'focus is on the email field');
}

/** The topic message is a visible alert and every box is flagged invalid and names it. */
function expectTopicError(h: Harness, focusedBox: HTMLInputElement | null): void {
  const text = NEWSLETTER_COPY.topicRequired;
  assert.equal(h.boxes.length, 2);
  for (const box of h.boxes) {
    assert.equal(box.getAttribute('aria-invalid'), 'true');
    const target = expectDescribedBy(box, text, h.form);
    assert.equal(target.getAttribute('role'), 'alert');
    expectVisibleError(target, text, h.form, TOPIC_ERROR_CLASS);
  }
  if (focusedBox) assert.equal(h.dom.window.document.activeElement, focusedBox, 'focus is on the first topic box');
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

for (const site of ['saoc', 'nos'] as const) {
  test(`sign-up (${site} footer): no topic ticked shows the clean topic message and sends nothing`, async () => {
    await withSignup(site, async (h) => {
      await typeEmail(h, GOOD_EMAIL);
      await press(boxFor(h.boxes, site));
      await submit(h);
      assert.deepEqual(alerts(h), [NEWSLETTER_COPY.topicRequired]);
      assert.equal(NEWSLETTER_COPY.topicRequired, 'Please select at least one newsletter topic.');
      assertNoPlaceholderWords(h);
      assert.equal(h.sent.length, 0);
      assert.equal(emailField(h).value, GOOD_EMAIL);
      expectTopicError(h, h.boxes[0]);
      assert.equal(emailField(h).getAttribute('aria-invalid'), null);
    });
  });

  test(`sign-up (${site} footer): empty email shows "Please insert your email." and sends nothing`, async () => {
    await withSignup(site, async (h) => {
      await submit(h);
      assert.equal(NEWSLETTER_COPY.emailRequired, 'Please insert your email.');
      expectEmailError(h, NEWSLETTER_COPY.emailRequired);
      assertNoPlaceholderWords(h);
      assert.equal(h.sent.length, 0);
    });
  });

  test(`sign-up (${site} footer): a malformed email shows the valid-address message, keeps the text`, async () => {
    await withSignup(site, async (h) => {
      await typeEmail(h, 'not-an-email');
      await submit(h);
      assert.equal(NEWSLETTER_COPY.invalidEmail, 'Please insert a valid email address.');
      expectEmailError(h, NEWSLETTER_COPY.invalidEmail);
      assert.equal(h.sent.length, 0);
      assert.equal(emailField(h).value, 'not-an-email');
    });
  });

  test(`sign-up (${site} footer): "+tag@example.com" shows the invalid-address message, sends nothing`, async () => {
    await withSignup(site, async (h) => {
      await typeEmail(h, '+tag@example.com');
      await submit(h);
      expectEmailError(h, NEWSLETTER_COPY.invalidEmail);
      assert.equal(h.sent.length, 0);
      assert.equal(emailField(h).value, '+tag@example.com');
    });
  });

  test(`sign-up (${site} footer): no email and no topic shows both messages, focuses the email`, async () => {
    await withSignup(site, async (h) => {
      await press(boxFor(h.boxes, site));
      await submit(h);
      expectEmailError(h, NEWSLETTER_COPY.emailRequired);
      expectTopicError(h, null);
      // The show footer's email message is itself an alert (under the field); the SAOC one is in the status line.
      const expectedAlerts = site === 'nos'
        ? [NEWSLETTER_COPY.emailRequired, NEWSLETTER_COPY.topicRequired]
        : [NEWSLETTER_COPY.topicRequired];
      assert.deepEqual(alerts(h), expectedAlerts);
      assertNoPlaceholderWords(h);
      assert.equal(h.sent.length, 0);
    });
  });

  test(`sign-up (${site} footer): a server refusal for topics shows the topic message once, visibly`, async () => {
    const respond = () =>
      new Response(JSON.stringify({ error: NEWSLETTER_COPY.topicRequired, field: 'topics' }), { status: 400 });
    await withSignup(site, async (h) => {
      await typeEmail(h, GOOD_EMAIL);
      await submit(h);
      assert.equal(h.sent.length, 1);
      assert.deepEqual(alerts(h), [NEWSLETTER_COPY.topicRequired]);
      expectTopicError(h, h.boxes[0]);
      const occurrences = (h.container.textContent ?? '').split(NEWSLETTER_COPY.topicRequired).length - 1;
      assert.equal(occurrences, 1);
    }, { respond });
  });

  test(`sign-up (${site} footer): a server 500 shows the generic message visibly, keeps the email`, async () => {
    const respond = () => new Response('Internal Server Error', { status: 500 });
    await withSignup(site, async (h) => {
      await typeEmail(h, GOOD_EMAIL);
      await submit(h);
      assert.equal(h.sent.length, 1);
      assert.equal(NEWSLETTER_COPY.genericError, 'Something went wrong. Please try again.');
      const status = h.container.querySelector('[role="status"]');
      assert.ok(status, 'no status region');
      assert.equal(status.getAttribute('aria-live'), 'polite');
      expectVisibleError(h.form.querySelector(`[id="${EMAIL_ID}-error"]`), NEWSLETTER_COPY.genericError, h.form, h.errorClass);
      expectDescribedBy(emailField(h), NEWSLETTER_COPY.genericError, h.form);
      assert.equal(emailField(h).value, GOOD_EMAIL);
      assert.equal(h.dom.window.document.activeElement, emailField(h));
      assert.equal((h.container.textContent ?? '').split(GOOD_EMAIL).length - 1, 0);
    }, { respond });
  });

  test(`sign-up (${site} footer): a network failure shows the generic message visibly`, async () => {
    await withSignup(site, async (h) => {
      globalThis.fetch = async () => {
        throw new Error('offline');
      };
      await typeEmail(h, GOOD_EMAIL);
      await submit(h);
      const status = h.container.querySelector('[role="status"]');
      assert.ok(status, 'no status region');
      expectVisibleError(h.form.querySelector(`[id="${EMAIL_ID}-error"]`), NEWSLETTER_COPY.genericError, h.form, h.errorClass);
      expectDescribedBy(emailField(h), NEWSLETTER_COPY.genericError, h.form);
      assert.equal(emailField(h).value, GOOD_EMAIL);
    });
  });
}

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

test('sign-up: a keyboard toggle (Space on the focused box) behaves as a plain checkbox', async () => {
  await withSignup('saoc', async (h) => {
    const saoc = boxFor(h.boxes, 'saoc');
    saoc.focus();
    await press(saoc);
    assert.deepEqual(state(h.boxes), { saoc: false, nos: false });
    assert.equal(h.dom.window.document.activeElement, saoc);
  });
});

test('sign-up (nos footer): the email error is an alert under the field, above Unsubscribe, with the invalid border hook', async () => {
  await withSignup('nos', async (h) => {
    await submit(h);
    const field = emailField(h);
    const error = h.form.querySelector(`[id="${EMAIL_ID}-error"]`);
    assert.ok(error, 'no email error element');
    assert.equal(error.getAttribute('role'), 'alert');
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    const unsubscribe = h.form.querySelector('a[href="/unsubscribe"]');
    assert.ok(unsubscribe, 'no unsubscribe link');
    const after = Node.DOCUMENT_POSITION_FOLLOWING;
    assert.ok(field.compareDocumentPosition(error) & after, 'error is not after the email field');
    assert.ok(error.compareDocumentPosition(unsubscribe) & after, 'error is not above the Unsubscribe link');
    assert.equal(h.container.querySelector('[role="status"]')?.textContent, '');
  });
});
