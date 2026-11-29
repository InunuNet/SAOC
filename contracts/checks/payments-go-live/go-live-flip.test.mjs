// Go-live flip: the REAL flags (no stubs) must yield live tickets, a door that admits them and refuses
// test-stamped ones, Ozow IsTest=false, and a PayFast that refuses every hand-off.
//
// Run as: npx tsx --test contracts/checks/payments-go-live/go-live-flip.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import vm from 'node:vm';

import ts from 'typescript';

import { createOzowProvider } from '../../../lib/payments/ozow.ts';
import { generateOzowHash, OZOW_OUTBOUND_FIELD_ORDER } from '../../../lib/ozow.ts';
import { createPayfastProvider } from '../../../lib/payments/payfast.ts';
import { OZOW_SANDBOX_MODE, PAYFAST_SANDBOX_MODE } from '../../../lib/payments/sandbox-mode.ts';
import { isTicketingTestMode } from '../../../lib/ticketing-test-mode.ts';
import { decideTestTicketAdmission } from '../../../lib/checkin-test-ticket-guard.ts';
import { isIssuanceTestMode } from '../../../lib/ticket-issuance-mode.ts';
import { isOzowSandboxTestModeEnabled } from '../../../lib/ozow-sandbox-test-mode.ts';
import {
  resolveExpectedGatewayAmount,
  resolveOzowInitiateAmount,
} from '../../../lib/ozow-sandbox-test-mode-shared.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const liveMode = !isTicketingTestMode();

test('all three go-live flags are live together', () => {
  assert.equal(liveMode, true);
  assert.equal(OZOW_SANDBOX_MODE, false);
  assert.equal(PAYFAST_SANDBOX_MODE, false);
});

test('tickets are live-stamped when the R0.01 toggle is off, test-stamped when it is on', () => {
  assert.equal(isIssuanceTestMode({ ozowSandboxTestMode: false }), false);
  assert.equal(isIssuanceTestMode({ ozowSandboxTestMode: true }), true);
});

test('door admits a live-stamped ticket and refuses test-stamped, legacy and untagged ones', () => {
  assert.equal(decideTestTicketAdmission({ issuedInTestMode: false, liveMode }), 'allow');
  assert.equal(decideTestTicketAdmission({ issuedInTestMode: true, liveMode }), 'reject_test_ticket');
  assert.equal(decideTestTicketAdmission({ issuedInTestMode: undefined, liveMode }), 'reject_test_ticket');
  assert.equal(decideTestTicketAdmission({ issuedInTestMode: 'false', liveMode }), 'reject_test_ticket');
});

test('a ticket stamped by the real issuance rule with the toggle on is refused at the door', () => {
  const stamped = isIssuanceTestMode({ ozowSandboxTestMode: true });
  assert.equal(decideTestTicketAdmission({ issuedInTestMode: stamped, liveMode }), 'reject_test_ticket');
  const livePurchase = isIssuanceTestMode({ ozowSandboxTestMode: false });
  assert.equal(decideTestTicketAdmission({ issuedInTestMode: livePurchase, liveMode }), 'allow');
});

test('Ozow initiate sends IsTest=false', async () => {
  const provider = createOzowProvider({
    env: { OZOW_SITE_CODE: 'LIVESITE001', OZOW_PRIVATE_KEY: 'k-private', OZOW_API_KEY: 'k-api' },
  });
  const result = await provider.initiate({
    reference: 'SAOC-2027-GOLIVE0001',
    amountFormatted: '0.01',
    itemName: 'Go-live check',
    returnUrl: 'https://example.test/return',
    cancelUrl: 'https://example.test/cancel',
    notifyUrl: 'https://example.test/notify',
  });
  assert.equal(result.ok, true);
  assert.equal(result.fields.IsTest, 'false');
});

test('Ozow readiness fails closed on the retired OZOW_SANDBOX_* key names', () => {
  const provider = createOzowProvider({
    env: { OZOW_SANDBOX_SITE_CODE: 'x', OZOW_SANDBOX_PRIVATE_KEY: 'y', OZOW_SANDBOX_API_KEY: 'z' },
  });
  assert.equal(provider.readiness('initiate').ready, false);
});

test('PayFast refuses initiate and is not ready to initiate, with credentials present', async () => {
  const provider = createPayfastProvider({
    env: {
      PAYFAST_SANDBOX_MERCHANT_ID: '10000100',
      PAYFAST_SANDBOX_MERCHANT_KEY: 'test-key',
      PAYFAST_SANDBOX_PASSPHRASE: 'test-pass',
    },
  });
  const readiness = provider.readiness('initiate');
  assert.equal(readiness.ready, false);
  assert.deepEqual(readiness.missing, ['payfast-live-path-not-built']);
  const result = await provider.initiate({
    reference: 'SAOC-2027-GOLIVE0002',
    amountFormatted: '250.00',
    itemName: 'x',
    returnUrl: 'https://example.test/return',
    cancelUrl: 'https://example.test/cancel',
    notifyUrl: 'https://example.test/notify',
  });
  assert.equal(result.ok, false);
});

// ---- R0.01 toggle while live (QA F1) ----------------------------------------------------------

const storedTrueDb = {
  collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => ({ enabled: true }) }) }) }),
};

async function withCapturedWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

test('a stored R0.01 toggle is ignored while live, with a server warning', async () => {
  const { value, warnings } = await withCapturedWarnings(() =>
    isOzowSandboxTestModeEnabled({ db: storedTrueDb }),
  );
  assert.equal(value, false);
  assert.ok(warnings.some((line) => line.includes('ozowSandboxTestMode')), 'a warning names the toggle');
});

test('with the stored toggle true, a ticket checkout takes the full price and a live stamp', async () => {
  const enabled = await isOzowSandboxTestModeEnabled({ db: storedTrueDb });
  assert.equal(resolveExpectedGatewayAmount('ozow', enabled), null);
  assert.equal(resolveOzowInitiateAmount(resolveExpectedGatewayAmount('ozow', enabled), '250.00'), '250.00');
  const stamped = isIssuanceTestMode({ ozowSandboxTestMode: enabled });
  assert.equal(stamped, false);
  assert.equal(decideTestTicketAdmission({ issuedInTestMode: stamped, liveMode }), 'allow');
});

test('vendor stand payment uses the same read: full price, no expected-amount override, live stamp', async () => {
  const enabled = await isOzowSandboxTestModeEnabled({ db: storedTrueDb });
  const expectedGatewayAmount = resolveExpectedGatewayAmount('ozow', enabled);
  assert.equal(expectedGatewayAmount, null);
  assert.equal(resolveOzowInitiateAmount(expectedGatewayAmount, '1500.00'), '1500.00');
  assert.equal(isIssuanceTestMode({ ozowSandboxTestMode: enabled }), false);
});

function loadRoute(relative, stubs) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const source = readFileSync(path.join(repoRoot, file), 'utf8');
    const code = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const resolve = (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      assert.fail(`Unapproved module: ${name}`);
    };
    vm.runInNewContext(code, { module: mod, exports: mod.exports, require: resolve, console, Response }, { filename: file, timeout: 5000 });
    return mod.exports;
  }
  return load(relative);
}

test('the admin route refuses to switch the R0.01 toggle on while live, and still allows off', async () => {
  const audits = [];
  const route = loadRoute('app/api/admin/settings/ozow-sandbox-test-mode/route.ts', {
    'next/cache': { revalidateTag: () => undefined },
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'firebase-admin/firestore': { getFirestore: () => ({}) },
    '@/lib/admin-auth': {
      getAdminSession: async () => ({ ok: true, decodedToken: { uid: 'owner', email: 'owner@example.invalid' } }),
      hasCapability: async () => true,
    },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    '@/lib/ozow-sandbox-test-mode': {
      isOzowSandboxTestModeEnabled: async () => false,
      OZOW_SANDBOX_BANNER_CACHE_TAG: 'tag',
    },
    '@/lib/payment-settings-audit': {
      writeAuditedSettingChange: async (db, args) => {
        audits.push(args);
        return { changed: true };
      },
    },
    '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => () => null },
    '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'national-show' },
    '@/lib/payments/sandbox-mode': { OZOW_SANDBOX_MODE, PAYFAST_SANDBOX_MODE },
  });
  const put = (enabled) =>
    route.PUT(new Request('http://fixture.invalid/x', { method: 'PUT', body: JSON.stringify({ enabled }) }));
  const on = await put(true);
  assert.equal(on.status, 400);
  assert.deepEqual(audits, [], 'nothing is written when the toggle is refused');
  const off = await put(false);
  assert.equal(off.status, 200);
  assert.equal(audits.length, 1);
});

// ---- IsTest=true notification while live (QA F4) ----------------------------------------------

const confirmEnv = { OZOW_SITE_CODE: 'LIVESITE001', OZOW_PRIVATE_KEY: 'k-private', OZOW_API_KEY: 'k-api' };
const liveNotification = (isTest) => ({
  reference: 'SAOC-2027-GOLIVE0003',
  rawStatus: 'Complete',
  grossAmount: '250.00',
  grossAmountCents: 25000,
  gatewayPaymentId: 'tx-1',
  sourceIp: null,
  sourceIpTrusted: null,
  raw: { IsTest: isTest },
});

async function confirmLive(isTest) {
  const calls = [];
  const provider = createOzowProvider({
    env: confirmEnv,
    fetch: async (url) => {
      calls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => [{ TransactionReference: 'SAOC-2027-GOLIVE0003', TransactionId: 'tx-1', Status: 'Complete' }],
      };
    },
  });
  const origError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.map(String).join(' '));
  try {
    return { result: await provider.confirmNotification(liveNotification(isTest)), calls, logged };
  } finally {
    console.error = origError;
  }
}

test('a hash-verified IsTest=true notification is refused and logged once live, without calling Ozow', async () => {
  const { result, calls, logged } = await confirmLive('true');
  assert.deepEqual(result, { confirmed: false, reason: 'not-valid' });
  assert.deepEqual(calls, [], 'no status request is made for a test notification');
  assert.ok(logged.some((line) => line.includes('IsTest')), 'the refusal is logged');
});

test("Ozow's real 'True' casing for IsTest is refused once live, without calling Ozow", async () => {
  for (const casing of ['True', 'TRUE']) {
    const { result, calls } = await confirmLive(casing);
    assert.deepEqual(result, { confirmed: false, reason: 'not-valid' }, casing);
    assert.deepEqual(calls, [], casing);
  }
});

test('an IsTest=false notification still confirms once live', async () => {
  const { result, calls } = await confirmLive('false');
  assert.deepEqual(result, { confirmed: true });
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].includes('IsTest=true'));
});

// ---- Mutation kills (QA F8) -------------------------------------------------------------------

test('the Ozow HashCheck is signed over the IsTest value that is sent, not a different one', async () => {
  const privateKey = 'k-private';
  const provider = createOzowProvider({
    env: { OZOW_SITE_CODE: 'LIVESITE001', OZOW_PRIVATE_KEY: privateKey, OZOW_API_KEY: 'k-api' },
  });
  const result = await provider.initiate({
    reference: 'SAOC-2027-GOLIVE0004',
    amountFormatted: '0.01',
    itemName: 'Go-live check',
    returnUrl: 'https://example.test/return',
    cancelUrl: 'https://example.test/cancel',
    notifyUrl: 'https://example.test/notify',
  });
  assert.equal(result.ok, true);
  const { HashCheck, ...signed } = result.fields;
  assert.equal(signed.IsTest, 'false');
  assert.equal(HashCheck, generateOzowHash(signed, OZOW_OUTBOUND_FIELD_ORDER, privateKey));
  assert.notEqual(HashCheck, generateOzowHash({ ...signed, IsTest: 'true' }, OZOW_OUTBOUND_FIELD_ORDER, privateKey));
});

test('Ozow initiate refuses when only the retired OZOW_SANDBOX_* keys are present (no fallback)', async () => {
  const provider = createOzowProvider({
    env: { OZOW_SANDBOX_SITE_CODE: 'x', OZOW_SANDBOX_PRIVATE_KEY: 'y', OZOW_SANDBOX_API_KEY: 'z' },
  });
  const result = await provider.initiate({
    reference: 'SAOC-2027-GOLIVE0005',
    amountFormatted: '250.00',
    itemName: 'x',
    returnUrl: 'https://example.test/return',
    cancelUrl: 'https://example.test/cancel',
    notifyUrl: 'https://example.test/notify',
  });
  assert.equal(result.ok, false);
});

test('check-in derives its live mode from the ticketing flag, so the door guard is wired to it', () => {
  const source = readFileSync(path.join(repoRoot, 'lib/checkin.ts'), 'utf8');
  assert.match(source, /liveMode:\s*!isTicketingTestMode\(\)/);
  assert.match(source, /decideTestTicketAdmission\(/);
});
