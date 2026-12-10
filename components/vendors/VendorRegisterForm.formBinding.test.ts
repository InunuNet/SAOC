import assert from 'node:assert/strict';
import test from 'node:test';

import { JSDOM } from 'jsdom';
import { createElement, type FunctionComponent } from 'react';

// A form built for one business, sent under another business's session: the server answers 409
// 'form-session-mismatch'. The vendor sees a calm panel with a Reload button, the form is gone so
// nothing can be sent again, and the saved draft stays under the original key.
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
dom.window.matchMedia = (() => ({ matches: false })) as unknown as typeof dom.window.matchMedia;

const doc = dom.window.document;
const DRAFT_KEY = 'form-binding-test';
const BINDING = 'binding-for-business-a';
const AGREE_STEP = 12;
const MISMATCH_TEXT = 'This form belongs to a different business. Reload the page to carry on.';

type FormProps = { draftKey: string; formBinding: string };

async function mountAgreePage() {
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { INITIAL_STATE } = await import('@/lib/vendor-register-form-initial-state');
  const { saveVendorRegisterDraft } = await import('@/lib/vendor-register-draft');
  const { VendorRegisterForm } = await import('./VendorRegisterForm');
  saveVendorRegisterDraft(dom.window.localStorage, DRAFT_KEY, {
    step: AGREE_STEP,
    state: {
      ...INITIAL_STATE,
      businessName: 'Business A',
      contactPersonName: 'Jo Grower',
      physicalAddressParts: { ...INITIAL_STATE.physicalAddressParts, street: '1 Orchid Road', city: 'Stellenbosch', postalCode: '7600' },
      contactCellPhone: '+27821234567',
      contactEmail: 'jo@example.com',
      emergencyContactName: 'Sam Grower',
      emergencyContactCellPhone: '+27831234567',
      productDescription: 'Cattleya hybrids',
      vendorCategory: ['orchids'],
      boothSize: 'single',
      powerRequired: 'false' as const,
      bringsGasEquipment: 'false' as const,
      staffCount: '2',
      signatureFullName: 'Jo Grower',
      termsAccepted: true,
    },
  });
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(VendorRegisterForm as FunctionComponent<FormProps>, {
        draftKey: DRAFT_KEY,
        formBinding: BINDING,
      }),
    );
  });
  return {
    act,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

async function submit(act: (fn: () => Promise<void>) => Promise<void>, status: number, body: unknown) {
  const sent: Array<Record<string, unknown>> = [];
  globals.fetch = async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body) as Record<string, unknown>);
    return { status, json: async () => body } as unknown as Response;
  };
  const terms = doc.getElementById('vendor-register-termsAccepted');
  assert.ok(terms, 'the Terms checkbox is on the last page');
  await act(async () => {
    terms.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  const button = doc.getElementById('vendor-register-submit');
  assert.ok(button, 'the Submit button is on the last page');
  await act(async () => {
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  if (sent.length === 0) assert.fail(`disabled=${(button as HTMLButtonElement).disabled} ${doc.body.textContent?.slice(-700)}`);
  return sent;
}

test('the registration is sent with the form binding as formFor', async () => {
  const view = await mountAgreePage();
  const sent = await submit(view.act, 500, { error: 'x' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.['formFor'], BINDING);
  await view.unmount();
});

test('a 409 form-session-mismatch shows the reload panel, hides the form and keeps the draft', async () => {
  const view = await mountAgreePage();
  const sent = await submit(view.act, 409, { error: 'form-session-mismatch' });
  assert.equal(sent.length, 1);
  assert.ok((doc.body.textContent ?? '').includes(MISMATCH_TEXT), doc.body.textContent?.slice(0, 400));
  assert.ok(doc.getElementById('vendor-register-reload'), 'a Reload button is offered');
  assert.equal(doc.getElementById('vendor-register-submit'), null, 'the form cannot be sent again');
  const raw = dom.window.localStorage.getItem(`saoc:vendor-register-draft:${DRAFT_KEY}`);
  assert.ok(raw, 'the draft stays in storage under its own key');
  assert.match(raw, /Business A/);
  await view.unmount();
});
