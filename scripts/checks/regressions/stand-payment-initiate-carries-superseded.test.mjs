// Regression test (round2 BUG 2, point d): a new Pay Now overwrites the whole stand order, so the
// record of money paid for superseded attempts must be carried over, never erased. Real initiate
// route, stubbed collaborators; no network.
//   node --test scripts/checks/regressions/stand-payment-initiate-carries-superseded.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FILE = 'app/api/vendors/stand-payment/initiate/route.ts';
const VSID = 'aB3dEfGh1234567890ZZ';
const noop = () => undefined;
const RECORD = { attemptA: { amountCents: 145000, recordedAt: 'ts', transactionId: 'gw-1' } };

function loadRoute(docs, writes) {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, FILE), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const ref = (name) => ({ name });
  const db = {
    collection: (name) => ({
      doc: () => ({ ...ref(name), get: async () => snap(name) }),
    }),
    runTransaction: async (fn) =>
      fn({
        get: async (r) => snap(r.name),
        set: (r, data) => void writes.push({ name: r.name, data }),
      }),
  };
  const snap = (name) => ({ exists: docs[name] !== undefined, data: () => docs[name] });
  const provider = {
    readiness: () => ({ ready: true }),
    initiate: async () => ({ ok: true, redirectUrl: 'https://gw.test', fields: {} }),
  };
  const stubs = {
    '@/lib/secrets': { getSecret: () => 'secret' },
    'next/server': { NextRequest: class {}, NextResponse: { json: (b, i) => Response.json(b, i) } },
    '@/lib/request-guards': { readJsonBodyWithinLimit: async () => ({ ok: true, value: { token: 't', boothSize: 1 } }) },
    '@/lib/client-ip': { rateLimitKeyFromHeaders: () => 'ip' },
    '@/lib/newsletter-rate-limit': { consumeRateLimit: () => ({ allowed: true }) },
    '@/lib/newsletter-rate-store': { createAttemptStore: noop, scopeAttemptsToRequest: () => ({}) },
    '@/lib/ticket-issuance-mode': { isIssuanceTestMode: () => false },
    'firebase-admin/firestore': { getFirestore: () => db, Timestamp: { now: () => 'now' } },
    '@/lib/firebase-admin': { initAdmin: noop },
    '@/lib/vendor-submissions': { VENDOR_SUBMISSIONS_COLLECTION: 'vendorSubmissions' },
    '@/lib/vendor-stand-orders': {
      VENDOR_STAND_ORDERS_COLLECTION: 'vendorStandOrders',
      buildVendorStandOrderRef: (id) => `VSO-${id}`,
      buildVendorStandOrderReference: (id, a) => `VSO-${id}::${a}`,
    },
    '@/lib/vendor-stand-pricing': {
      deriveVendorStandEarlyBirdCutoffIso: () => 'c',
      resolveVendorStandPrice: () => ({ ok: true, amount: 1450, tier: 'standard' }),
    },
    '@/lib/vendor-stand-payment-token': { verifyVendorStandPaymentToken: () => ({ ok: true, vendorSubmissionId: VSID }) },
    '@/lib/payments': { resolveProvider: () => provider },
    '@/lib/payments/pending-hold': { PENDING_NOTICE_BODY: 'p', isPendingPaymentHoldActive: () => false },
    '@/lib/payments/gateway-field-limits': { PAYFAST_FIELD_MAX_LENGTH: 100, clampToMaxLength: (v) => v },
    '@/lib/vendor-stand-return': { buildVendorStandReturnUrl: () => 'https://r.test' },
    '@/lib/payments/active-gateway': { resolveActiveGateway: async () => 'fake' },
    '@/lib/ozow-sandbox-test-mode': {
      isOzowSandboxTestModeEnabled: async () => false,
      resolveExpectedGatewayAmount: () => null,
      resolveOzowInitiateAmount: (a) => a,
    },
    '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => () => ({ startDate: '2027-09-23' }) },
    '@/lib/site-hosts': { nosOrigin: () => 'https://n.test', nosUrl: (p) => `https://n.test${p}` },
    '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'show' },
    'node:crypto': { randomBytes: () => Buffer.from('0123456789abcdef', 'hex') },
  };
  const loaded = { exports: {} };
  const resolve = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `Unapproved module: ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(
    code,
    {
      module: loaded, exports: loaded.exports, require: resolve, Response, Promise, Object, Number,
      String, Math, Date, Error, Buffer, console: { error: noop, log: noop, warn: noop },
    },
    { filename: FILE },
  );
  return loaded.exports.POST;
}

async function initiate(order) {
  const docs = {
    vendorSubmissions: { status: 'approved', businessName: 'Fynbos', contactEmail: 'j@example.com' },
    vendorStandOrders: order,
  };
  const writes = [];
  const POST = loadRoute(docs, writes);
  try {
    await POST({ headers: new Headers() });
  } catch {
    // Only the order write matters here; later gateway steps are not under test.
  }
  return writes.find((w) => w.name === 'vendorStandOrders');
}

test('a re-initiate carries the superseded-attempts record over', async () => {
  const write = await initiate({ status: 'pending', attemptId: 'attemptB', supersededPaidAttempts: RECORD });
  assert.ok(write, 'the order was written');
  assert.deepEqual(write.data.supersededPaidAttempts, RECORD);
});

test('regression: an order with no record gets none and no undefined property', async () => {
  const write = await initiate({ status: 'pending', attemptId: 'attemptB' });
  assert.ok(write, 'the order was written');
  assert.equal(Object.hasOwn(write.data, 'supersededPaidAttempts'), false);
  assert.equal(Object.values(write.data).some((v) => v === undefined), false);
});
