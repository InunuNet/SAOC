import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement } from 'react';

// A legacy sizeless record with stored tables, with no per-size orders passed in: the page shows
// the stand quote (R3,500). The server's 409 carries the real order (stand plus tables); the form
// must adopt it, show its total, and post that amount on the retry.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
});
const globals = globalThis as unknown as Record<string, unknown>;
globals.window = dom.window;
globals.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globals.IS_REACT_ACT_ENVIRONMENT = true;

const doc = dom.window.document;
const SERVER_ORDER = {
  lines: [
    { key: 'stand', label: 'Single Booth', quantity: 1, unitAmountCents: 350000, lineAmountCents: 350000, regularUnitAmountCents: null },
    { key: 'tables', label: 'Tables', quantity: 2, unitAmountCents: 40000, lineAmountCents: 80000, regularUnitAmountCents: null },
  ],
  totalCents: 430000,
};

test('a 409 on a legacy sizeless record adopts the server order and the retry posts its total', async () => {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { VendorStandPaymentForm } = await import('./VendorStandPaymentForm');
  const { VENDOR_STAND_PRICE_CHANGED_CODE } = await import('@/lib/vendor-stand-price-quote');

  const posted: Array<Record<string, unknown>> = [];
  globals.fetch = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    posted.push(body);
    if (body.expectedAmountCents !== SERVER_ORDER.totalCents) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          code: VENDOR_STAND_PRICE_CHANGED_CODE,
          quotes: null,
          order: SERVER_ORDER,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ processUrl: 'https://pay.example/', fields: { a: 'b' } }),
    };
  };

  const root = createRoot(doc.getElementById('root') as HTMLElement);
  await act(async () => {
    root.render(
      createElement(VendorStandPaymentForm, {
        token: 't',
        businessName: 'Cape Orchids',
        prices: [{ size: 1, amount: 3500, amountCents: 350000, regularAmount: null }],
      }),
    );
  });
  assert.match(doc.body.textContent ?? '', /Total\s*R3,500/);

  const form = doc.querySelector('form');
  assert.ok(form);
  const submit = async () =>
    act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });

  await submit();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].expectedAmountCents, 350000);
  assert.match(doc.body.textContent ?? '', /Total\s*R4,300/);
  assert.match(doc.body.textContent ?? '', /Tables/);
  assert.match(doc.body.textContent ?? '', /price for your stand has changed/);

  await submit();
  assert.equal(posted.length, 2);
  assert.equal(posted[1].expectedAmountCents, 430000);
  assert.equal(posted[1].boothSize, 1);
  assert.equal(doc.querySelector('[role="alert"]'), null);
});
