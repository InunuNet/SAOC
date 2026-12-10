// Regression test (round2 BUG 13): a vendor who has already paid and reopens the emailed payment
// link must see "This stand has already been paid for." (the sentence the initiate route uses),
// not the invalid-link text. Every other unusable case keeps the invalid-link text, and a usable
// link still renders the payment form. Real page module, stubbed data layer; no network.
//   node --test scripts/checks/regressions/vendor-payment-page-paid-state.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FILE = 'app/(nos)/national-show/vendors/payment/page.tsx';
const VSID = 'sub-1';
const PAID_SENTENCE = 'This stand has already been paid for.';
const INVALID_TEXT = 'This payment link is no longer valid.';
const noop = () => undefined;

const element = (type, props) => ({ type, props });
const jsxRuntime = { jsx: element, jsxs: element, Fragment: 'Fragment' };

function flattenText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  return flattenText(node.props?.children);
}

function containsType(node, type) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((child) => containsType(child, type));
  return node.type === type || containsType(node.props?.children, type);
}

function loadPage({ submission, order, tokenOk = true }) {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, FILE), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const FormStub = () => undefined;
  const docs = { vendorSubmissions: submission, vendorStandOrders: order };
  const stubs = {
    'react/jsx-runtime': jsxRuntime,
    '@/lib/secrets': { getSecret: () => 'secret' },
    'firebase-admin/firestore': {
      getFirestore: () => ({
        collection: (name) => ({
          doc: () => ({
            get: async () => ({ exists: docs[name] !== undefined, data: () => docs[name] }),
          }),
        }),
      }),
    },
    '@/lib/firebase-admin': { initAdmin: noop },
    '@/components/nos/NosHero': { NosHero: () => undefined },
    '@/components/vendors/VendorStandPaymentForm': { VendorStandPaymentForm: FormStub },
    '@/lib/vendor-submissions': { VENDOR_SUBMISSIONS_COLLECTION: 'vendorSubmissions' },
    '@/lib/vendor-stand-orders': { VENDOR_STAND_ORDERS_COLLECTION: 'vendorStandOrders' },
    // The usable-link case reaches the order resolvers; they are not what this test checks.
    '@/lib/vendor-stand-price-quote': { buildVendorStandPriceQuotes: () => [] },
    '@/lib/vendor-stand-pricing': { deriveVendorStandEarlyBirdCutoffIso: () => null },
    '@/lib/vendor-order-charge': {
      resolveVendorOrderCharge: () => ({ ok: true, lines: [], totalCents: 0 }),
      resolveVendorOrdersBySize: () => null,
    },
    '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => () => null },
    '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'national-show' },
    '@/lib/payments/pending-hold': {
      PENDING_NOTICE_BODY: 'pending body',
      PENDING_NOTICE_HEADING: 'pending heading',
      isPendingPaymentHoldActive: () => false,
    },
    '@/lib/vendor-stand-payment-token': {
      verifyVendorStandPaymentToken: () => (tokenOk ? { ok: true, vendorSubmissionId: VSID } : { ok: false }),
    },
    // SEC-22: these tests use a link record-less submission and an order outside the window.
    '@/lib/vendor-stand-payment-link': { decideStandLinkUse: () => ({ ok: true }) },
    '@/lib/stand-order-standing': { isStandAttemptInFlight: () => false },
    '@/lib/seo': { buildPageMetadata: (m) => m },
    '@/app/(nos)/national-show/og-image': { nosOgImage: () => 'og' },
    '@/lib/site-hosts': { saocUrl: (p) => p },
    '@/components/ui/SiteLink': { SiteLink: () => undefined },
  };
  const loaded = { exports: {} };
  const resolve = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `Unapproved module: ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(
    code,
    {
      module: loaded, exports: loaded.exports, require: resolve, Promise, Object, Date,
      console: { error: noop, log: noop, warn: noop },
    },
    { filename: FILE },
  );
  return { Page: loaded.exports.default, FormStub };
}

async function render(options) {
  const { Page, FormStub } = loadPage(options);
  const tree = await Page({ searchParams: Promise.resolve({ token: 'tok' }) });
  return { text: flattenText(tree), hasForm: containsType(tree, FormStub) };
}

const approved = { status: 'approved', businessName: 'Fynbos Pottery' };

test('a paid vendor reopening the link sees the already-paid sentence', async () => {
  const { text, hasForm } = await render({ submission: approved, order: { status: 'paid' } });
  assert.ok(text.includes(PAID_SENTENCE), text);
  assert.ok(!text.includes(INVALID_TEXT), text);
  assert.equal(hasForm, false);
});

test('regression: an unpaid vendor still gets the payment form', async () => {
  const { text, hasForm } = await render({ submission: approved, order: { status: 'pending' } });
  assert.equal(hasForm, true);
  assert.ok(!text.includes(PAID_SENTENCE));
  assert.ok(!text.includes(INVALID_TEXT));
});

test('regression: invalid token, missing or non-approved submission keep the invalid-link text', async () => {
  for (const options of [
    { submission: approved, order: undefined, tokenOk: false },
    { submission: undefined, order: undefined },
    { submission: { status: 'rejected' }, order: { status: 'paid' } },
  ]) {
    const { text, hasForm } = await render(options);
    assert.ok(text.includes(INVALID_TEXT), text);
    assert.ok(!text.includes(PAID_SENTENCE), text);
    assert.equal(hasForm, false);
  }
});
