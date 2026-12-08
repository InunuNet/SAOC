// Regression test: when the gateway status check FAILS TO RUN (confirmNotification reports
// 'request-failed': timeout or 5xx) the stand-payment handler answers 503 so the gateway retries
// (audit F5), as the ticket handler does. Every other outcome stays a 200 acknowledgement.
// Real handler, fake provider and fake Firestore; no network.
//   node --test scripts/checks/regressions/stand-payment-status-check-retry.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as nodeCrypto from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FILE = 'lib/vendor-stand-payment-notification.ts';
const VSID = 'aB3dEfGh1234567890ZZ';
const REFERENCE = `VSO-${VSID}`;

const jsonResponse = (body, init) => new Response(JSON.stringify(body), init);
const noop = () => undefined;

// lib/deploy-env.ts is pure (no imports, no I/O), so the real module is loaded.
function loadPureDeployEnv() {
  return loadPure('lib/deploy-env.ts', {});
}
// lib/mail-origins.ts only maps an environment to origins through deploy-env, so it is real too.
function loadPure(file, modules) {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  const req = (name) => {
    assert.ok(Object.hasOwn(modules, name), `Unapproved module: ${name}`);
    return modules[name];
  };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require: req, URL, Object, String, Array, Set, Map, Error, Number, Math, Date, JSON }, { timeout: 5000 });
  return mod.exports;
}

// The handler reads the order first, then asks lib/payments to verify the notice with the key set
// of the order's mode (live-beta-split F4). The stub stands in for that step and hands back the
// fake provider, so no key is read; a verification the test wants refused returns the real
// refusal shape.
function loadHandler(fakeProvider, verified = true) {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, FILE), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const stubs = {
    '@/lib/deploy-env': loadPureDeployEnv(),
    '@/lib/mail-origins': loadPure('lib/mail-origins.ts', { '@/lib/deploy-env': loadPureDeployEnv() }),
    'next/server': { NextResponse: { json: jsonResponse } },
    'firebase-admin/firestore': { getFirestore: noop, Timestamp: { now: noop } },
    '@/lib/firebase-admin': { initAdmin: noop },
    '@/lib/payments': {
      peekNotificationReference: () => REFERENCE,
      verifyNotificationForOrder: async () =>
        verified
          ? {
              verified: true,
              mode: 'sandbox',
              provider: fakeProvider,
              notification: { reference: REFERENCE, rawStatus: 'COMPLETE', amount: 100, gatewayPaymentId: 'g1' },
            }
          : { verified: false, reason: 'bad-signature', reference: null, mode: null },
    },
    '@/lib/payment-mode-mismatch': { recordPaymentModeMismatch: async () => undefined },
    '@/lib/request-guards': { readBodyTextWithinLimit: async () => 'body' },
    '@/lib/vendor-stand-orders': {
      VENDOR_STAND_ORDERS_COLLECTION: 'vendorStandOrders',
      parseVendorSubmissionIdFromStandOrderRef: (ref) => (ref.startsWith('VSO-') ? ref.slice(4) : null),
      parseAttemptIdFromStandOrderRef: () => null,
    },
    '@/lib/vendor-submissions': { VENDOR_SUBMISSIONS_COLLECTION: 'vendorSubmissions' },
    '@/lib/vendor-stand-order-amount': { vendorStandOrderAmountMatches: () => true },
    // SEC-22: the attempt ledger and paid-notification decision are pure, so the real module is loaded.
    // stand-link-sec22 (QA r1): it now hashes overflow dedupe keys (node:crypto) and reads the
    // gateway-Pending hold rule (pure, loaded for real).
    '@/lib/vendor-stand-attempts': loadPure('lib/vendor-stand-attempts.ts', {
      'node:crypto': nodeCrypto,
      '@/lib/deploy-env': loadPureDeployEnv(),
      '@/lib/payments/pending-hold': loadPure('lib/payments/pending-hold.ts', {}),
      '@/lib/vendor-stand-order-amount': { vendorStandOrderAmountMatches: () => true },
    }),
    '@/lib/confirmation-email': { deliverConfirmationEmailAfterCommit: async () => undefined },
    '@/lib/vendor-payment-admin-notice': { sendVendorPaymentAdminNoticeEmail: async () => undefined },
    '@/lib/vendor-payment-confirmation': { sendVendorPaymentConfirmationEmail: async () => undefined },
    '@/lib/site-hosts': { saocUrl: (p) => `https://saoc.test${p}` },
    // vendor-listing-finish: the post-commit listing publish. Mirrors the real fail-safe hook:
    // it always resolves and never throws, and these tests never reach a paid commit anyway.
    '@/lib/vendor-listing-sync': {
      runListingSyncAfterCommit: async () => undefined,
      syncVendorListingAfterPayment: async () => undefined,
    },
  };
  const loaded = { exports: {} };
  const resolve = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `Unapproved module: ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(
    code,
    { module: loaded, exports: loaded.exports, require: resolve, Response, Promise, Object, Number, String, Math, Date, Error, console: { error: noop, log: noop, warn: noop } },
    { filename: FILE }
  );
  return loaded.exports.POST;
}

// A pending stand order for the fake provider; the transaction body is never reached on failure.
const fakeDb = () => {
  const ref = { id: VSID };
  const doc = { exists: true, data: () => ({ gateway: 'fake', status: 'pending', amount: 100 }) };
  return {
    collection: () => ({ doc: () => ref }),
    runTransaction: async () => undefined,
    _doc: doc,
  };
};
// The handler's pre-read goes through ref.get(); give the ref one.
function dbWithOrder() {
  const db = fakeDb();
  const ref = { id: VSID, get: async () => db._doc };
  db.collection = () => ({ doc: () => ref });
  return db;
}

const provider = (confirmation) => ({
  id: 'fake',
  verifyNotification: async () => ({
    verified: true,
    notification: { reference: REFERENCE, rawStatus: 'COMPLETE', amount: 100, gatewayPaymentId: 'g1' },
  }),
  mapStatus: () => 'paid',
  confirmNotification: async () => confirmation,
});

async function status(confirmation) {
  const fake = provider(confirmation);
  const POST = loadHandler(fake);
  const response = await POST(fake.id, { headers: new Headers() }, { db: dbWithOrder() });
  return response.status;
}

test('request-failed status check answers 503 so the gateway retries', async () => {
  assert.equal(await status({ confirmed: false, reason: 'request-failed' }), 503);
});

test('other failed confirmations stay a 200 acknowledgement', async () => {
  assert.equal(await status({ confirmed: false, reason: 'not-valid' }), 200);
  assert.equal(await status({ confirmed: false, reason: 'not-configured' }), 200);
});

test('a confirmed payment is still acknowledged with 200', async () => {
  assert.equal(await status({ confirmed: true }), 200);
});

test('the handler never answers 503 for an unverified notification', async () => {
  const fake = provider({ confirmed: true });
  const POST = loadHandler(fake, false);
  const response = await POST(fake.id, { headers: new Headers() }, { db: dbWithOrder() });
  assert.equal(response.status, 200);
});
