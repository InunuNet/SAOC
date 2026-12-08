import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { act, createElement, useState, type ReactElement } from 'react';

import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';

import { DoorScannerSwitch } from './DoorScannerSwitch';
import { TicketsTable, type TicketRow } from './TicketsTable';
import { TicketVoidControl } from './TicketVoidControl';
import { VendorPaymentLinkControl } from './VendorPaymentLinkControl';
import { VendorPaymentLinkRevokeControl } from './VendorPaymentLinkRevokeControl';

// Designer P3s (SEC-22 UI check, 8 Dec 2026): focus after success, a live region mounted empty,
// a door switch that keeps focus, and labels that contain their visible text.

const DOM_GLOBALS = [
  'window',
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLButtonElement',
  'Node',
  'Event',
  'MouseEvent',
  'self',
] as const;
const ROUTER_STUB = {
  refresh: () => undefined,
  push: () => undefined,
  replace: () => undefined,
  back: () => undefined,
  forward: () => undefined,
  prefetch: () => undefined,
  bfcacheId: 'test',
};

async function withDom(
  element: ReactElement,
  run: (container: Element, dom: JSDOM) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
  const domWindow = dom.window as unknown as Record<string, unknown>;
  domWindow.matchMedia = () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined });
  for (const key of DOM_GLOBALS) {
    Object.defineProperty(globalThis, key, { value: domWindow[key], configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true });
  // jsdom has no CSS.escape; DetailDrawer uses it to find the row's View control.
  Object.defineProperty(globalThis, 'CSS', { value: { escape: (v: string) => v }, configurable: true, writable: true });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  assert.ok(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    await run(container, dom);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const key of DOM_GLOBALS) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
    Reflect.deleteProperty(globalThis, 'CSS');
  }
}

async function click(dom: JSDOM, el: Element | null | undefined): Promise<void> {
  assert.ok(el);
  await act(async () => {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function buttonByText(container: Element, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent === text);
}

test('revoke control: status region is mounted empty, then holds focus after success', async () => {
  const element = createElement(VendorPaymentLinkRevokeControl, {
    disabled: false,
    onRevoke: async () => true,
  });
  await withDom(element, async (container, dom) => {
    const status = container.querySelector('[role="status"]');
    assert.ok(status);
    assert.equal(status.textContent, '');
    await click(dom, buttonByText(container, 'Disable payment link'));
    assert.equal(container.querySelector('[role="alert"]')?.textContent, '');
    await click(dom, buttonByText(container, 'Disable link'));
    const after = container.querySelector('[role="status"]');
    assert.equal(after, status, 'the same node is kept, so the text is injected not mounted');
    assert.equal(after.textContent, 'Payment link disabled.');
    assert.ok(after.className.includes('focus-visible:outline'), 'shared focus ring');
    assert.equal(dom.window.document.activeElement, after);
  });
});

test('revoke control: the alert region is mounted empty and receives the failure text', async () => {
  const element = createElement(VendorPaymentLinkRevokeControl, {
    disabled: false,
    onRevoke: async () => false,
  });
  await withDom(element, async (container, dom) => {
    await click(dom, buttonByText(container, 'Disable payment link'));
    const alert = container.querySelector('[role="alert"]');
    assert.ok(alert);
    assert.equal(alert.textContent, '');
    await click(dom, buttonByText(container, 'Disable link'));
    assert.equal(container.querySelector('[role="alert"]'), alert);
    assert.notEqual(alert.textContent, '');
  });
});

test('void control: status region is mounted empty, then holds focus after success', async () => {
  const element = createElement(
    AppRouterContext.Provider,
    { value: ROUTER_STUB },
    createElement(TicketVoidControl, { bookingRef: 'SAOC-TEST' }),
  );
  await withDom(element, async (container, dom) => {
    const status = container.querySelector('[role="status"]');
    assert.ok(status);
    assert.equal(status.textContent, '');
    assert.ok(status.classList.contains('sr-only'), 'empty region takes no gap in the flex parent');
    await click(dom, buttonByText(container, 'Void'));
    assert.equal(container.querySelector('[role="alert"]')?.textContent, '');
    await click(dom, container.querySelectorAll('button')[0]);
    const after = container.querySelector('[role="status"]');
    assert.equal(after, status);
    assert.equal(after.textContent, 'Voided');
    assert.ok(!after.classList.contains('sr-only'));
    assert.ok(after.className.includes('focus-visible:outline'), 'shared focus ring');
    assert.equal(dom.window.document.activeElement, after);
  });
});

test('door switch: the selected button is aria-disabled, keeps focus and ignores clicks', async () => {
  const changes: boolean[] = [];
  const element = createElement(DoorScannerSwitch, {
    on: true,
    saving: false,
    onLabel: 'On',
    offLabel: 'Off',
    onChange: (next: boolean) => changes.push(next),
  });
  await withDom(element, async (container, dom) => {
    const onButton = buttonByText(container, 'On');
    assert.ok(onButton);
    assert.equal(onButton.hasAttribute('disabled'), false);
    assert.equal(onButton.getAttribute('aria-disabled'), 'true');
    assert.equal(onButton.getAttribute('aria-pressed'), 'true');
    onButton.focus();
    await click(dom, onButton);
    assert.deepEqual(changes, []);
    assert.equal(dom.window.document.activeElement, onButton);
    await click(dom, buttonByText(container, 'Off'));
    assert.deepEqual(changes, [false]);
  });
});

test('door switch: while saving, buttons are aria-disabled, busy, focused and inert', async () => {
  const changes: boolean[] = [];
  const element = createElement(DoorScannerSwitch, {
    on: true,
    saving: true,
    onLabel: 'On',
    offLabel: 'Off',
    onChange: (next: boolean) => changes.push(next),
  });
  await withDom(element, async (container, dom) => {
    const offButton = buttonByText(container, 'Off');
    assert.ok(offButton);
    offButton.focus();
    await click(dom, offButton);
    assert.deepEqual(changes, []);
    for (const button of container.querySelectorAll('button')) {
      assert.equal(button.hasAttribute('disabled'), false);
      assert.equal(button.getAttribute('aria-disabled'), 'true');
      assert.equal(button.getAttribute('aria-busy'), 'true');
    }
    assert.equal(dom.window.document.activeElement, offButton);
  });
});

test('payment link control: the button name is its visible text (label in name)', async () => {
  for (const [paymentUrl, isPending, text] of [
    [null, false, 'Get new payment link'],
    ['https://example.test/pay', false, 'Copy payment link'],
    [null, true, 'Generating…'],
  ] as const) {
    const element = createElement(VendorPaymentLinkControl, {
      isPending,
      paymentUrl,
      onRequestLink: () => undefined,
      onCopyLink: () => undefined,
    });
    await withDom(element, async (container) => {
      const button = container.querySelector('button');
      assert.ok(button);
      assert.equal(button.textContent, text);
      const label = button.getAttribute('aria-label');
      assert.ok(label === null || label.startsWith(text));
    });
  }
});

test('tickets table: the void status stays mounted and focused after the refresh sets voidedAt', async () => {
  const baseRow: TicketRow = {
    id: 'row-1',
    bookingRef: 'SAOC-TEST',
    attendeeName: 'Test Attendee',
    attendeeEmail: 'attendee@example.test',
    ticketType: 'Day Visitor',
    status: 'paid',
    displayState: 'paid',
    displayLabel: 'Paid',
    displayReason: null,
    purchasedAt: null,
  };
  function Harness() {
    const [voidedAt, setVoidedAt] = useState<string | null>(null);
    const router = { ...ROUTER_STUB, refresh: () => setVoidedAt('2026-12-08T10:00:00.000Z') };
    return createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(TicketsTable, { tickets: [{ ...baseRow, voidedAt }], canVoid: true }),
    );
  }
  await withDom(createElement(Harness), async (container, dom) => {
    await click(dom, container.querySelector('tbody tr'));
    await click(dom, buttonByText(container, 'Void'));
    await click(dom, buttonByText(container, 'Void'));
    const status = container.querySelector('[role="status"]');
    assert.ok(status);
    assert.equal(status.textContent, 'Voided');
    assert.equal(dom.window.document.activeElement, status);
    assert.ok(container.querySelector('[role="status"]') === status, 'not remounted by the refresh');
  });
});

test('both controls: the alert exists at first render and a stale error is cleared on cancel and reopen', async () => {
  const revoke = createElement(VendorPaymentLinkRevokeControl, {
    disabled: false,
    onRevoke: async () => false,
  });
  const voidControl = createElement(
    AppRouterContext.Provider,
    { value: ROUTER_STUB },
    createElement(TicketVoidControl, { bookingRef: 'SAOC-TEST' }),
  );
  for (const [element, openLabel, confirmIndex] of [
    [revoke, 'Disable payment link', 0],
    [voidControl, 'Void', 0],
  ] as const) {
    await withDom(element, async (container, dom) => {
      globalThis.fetch = async () => new Response('{}', { status: 500 });
      const alert = container.querySelector('[role="alert"]');
      assert.ok(alert, 'alert region exists before anything is opened');
      assert.equal(alert.textContent, '');
      assert.ok(alert.classList.contains('sr-only'));
      await click(dom, buttonByText(container, openLabel));
      await click(dom, container.querySelectorAll('button')[confirmIndex]);
      assert.equal(container.querySelector('[role="alert"]'), alert, 'same node');
      assert.notEqual(alert.textContent, '');
      await click(dom, buttonByText(container, 'Cancel'));
      assert.equal(alert.textContent, '', 'cleared on cancel');
      await click(dom, buttonByText(container, openLabel));
      assert.equal(container.querySelector('[role="alert"]')?.textContent, '');
    });
  }
});

test('tickets table: a void left running across close and reopen does not leave an active Void button', async () => {
  const baseRow: TicketRow = {
    id: 'row-1',
    bookingRef: 'SAOC-TEST',
    attendeeName: 'Test Attendee',
    attendeeEmail: 'attendee@example.test',
    ticketType: 'Day Visitor',
    status: 'paid',
    displayState: 'paid',
    displayLabel: 'Paid',
    displayReason: null,
    purchasedAt: null,
  };
  function Harness() {
    const [voidedAt, setVoidedAt] = useState<string | null>(null);
    const router = { ...ROUTER_STUB, refresh: () => setVoidedAt('2026-12-08T10:00:00.000Z') };
    return createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(TicketsTable, { tickets: [{ ...baseRow, voidedAt }], canVoid: true }),
    );
  }
  await withDom(createElement(Harness), async (container, dom) => {
    let release: () => void = () => undefined;
    globalThis.fetch = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(new Response('{}', { status: 200 }));
      });
    await click(dom, container.querySelector('tbody tr'));
    await click(dom, buttonByText(container, 'Void'));
    await click(dom, buttonByText(container, 'Void'));
    await click(dom, container.querySelector('button[aria-label="Close"]'));
    await click(dom, container.querySelector('tbody tr'));
    await act(async () => {
      release();
    });
    assert.equal(buttonByText(container, 'Void'), undefined, 'no active Void button on a voided ticket');
  });
});

test('tickets table: an alreadyVoided answer is not treated as this void and focus stays in the drawer', async () => {
  const baseRow: TicketRow = {
    id: 'row-1',
    bookingRef: 'SAOC-TEST',
    attendeeName: 'Test Attendee',
    attendeeEmail: 'attendee@example.test',
    ticketType: 'Day Visitor',
    status: 'paid',
    displayState: 'paid',
    displayLabel: 'Paid',
    displayReason: null,
    purchasedAt: null,
  };
  function Harness() {
    const [voidedAt, setVoidedAt] = useState<string | null>(null);
    const router = { ...ROUTER_STUB, refresh: () => setVoidedAt('2026-12-08T10:00:00.000Z') };
    return createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(TicketsTable, { tickets: [{ ...baseRow, voidedAt }], canVoid: true }),
    );
  }
  await withDom(createElement(Harness), async (container, dom) => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ success: true, alreadyVoided: true }), { status: 200 });
    await click(dom, container.querySelector('tbody tr'));
    await click(dom, buttonByText(container, 'Void'));
    await click(dom, buttonByText(container, 'Void'));
    assert.equal(container.querySelector('[role="status"]'), null, 'no void control for a ticket voided elsewhere');
    assert.equal(buttonByText(container, 'Void'), undefined);
    const active = dom.window.document.activeElement;
    assert.notEqual(active, dom.window.document.body, 'focus did not drop to body');
    assert.ok(container.querySelector('[role="dialog"]')?.contains(active), 'focus is inside the drawer');
  });
});

test('both controls: focus moved elsewhere during the request is not stolen by the status', async () => {
  let releaseRevoke: () => void = () => undefined;
  const revoke = createElement(VendorPaymentLinkRevokeControl, {
    disabled: false,
    onRevoke: () =>
      new Promise<boolean>((resolve) => {
        releaseRevoke = () => resolve(true);
      }),
  });
  const voidControl = createElement(
    AppRouterContext.Provider,
    { value: ROUTER_STUB },
    createElement(TicketVoidControl, { bookingRef: 'SAOC-TEST' }),
  );
  for (const [control, openLabel, confirmLabel, text] of [
    [revoke, 'Disable payment link', 'Disable link', 'Payment link disabled.'],
    [voidControl, 'Void', 'Void', 'Voided'],
  ] as const) {
    const element = createElement('div', null, control, createElement('button', { type: 'button' }, 'Elsewhere'));
    await withDom(element, async (container, dom) => {
      let releaseVoid: () => void = () => undefined;
      globalThis.fetch = () =>
        new Promise<Response>((resolve) => {
          releaseVoid = () => resolve(new Response('{}', { status: 200 }));
        });
      await click(dom, buttonByText(container, openLabel));
      const confirmButtons = [...container.querySelectorAll('button')].filter((b) => b.textContent === confirmLabel);
      await click(dom, confirmButtons[confirmButtons.length - 1]);
      const elsewhere = buttonByText(container, 'Elsewhere');
      assert.ok(elsewhere);
      elsewhere.focus();
      await act(async () => {
        releaseRevoke();
        releaseVoid();
      });
      const status = container.querySelector('[role="status"]');
      assert.equal(status?.textContent, text, 'the text still lands in the live region');
      assert.equal(dom.window.document.activeElement, elsewhere, 'focus stays where the user put it');
    });
  }
});
