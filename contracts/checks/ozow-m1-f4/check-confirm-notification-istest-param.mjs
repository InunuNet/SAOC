// F4 (ozow-payment-provider) — GetTransactionByReference 404 fix. Root cause (see
// contracts/golden/ozow-m1-f4/README.md §8): Ozow's own current https://ozow.com/integrations
// docs (Step 3) document an `IsTest` query parameter on GetTransactionByReference — "Defaults to
// false. Use true only to get results for test requests." confirmNotification() never sent it, so
// a real, hash-verified, IsTest=true, Status=Complete transaction (reference
// SAOC-2027-74NG1P6W9RKK) 404'd against an implicit IsTest=false filter and the order was
// wrongly, if safely, left `reserved` forever.
//
// Proves, offline, against the REAL createOzowProvider() (env/fetch deps-injected, no network):
//   1. A notification with raw.IsTest === 'true' -> confirmNotification() sends
//      IsTest=true (query param) to GetTransactionByReference, and the response's matching
//      Status:'Complete' row -> confirmed:true. THIS IS THE EXACT BUG SCENARIO.
//   2. A notification with raw.IsTest === 'false' (or absent) -> the request sent carries NO
//      IsTest param at all (byte-identical to this codebase's pre-fix behaviour) -> real
//      transactions are unaffected by this fix.
//   3. A notification claiming raw.IsTest === 'true' but whose matched row's Status is NOT
//      'Complete' -> confirmed:false/not-valid — sending IsTest=true never bypasses the existing
//      Status check.
//   4. No matching TransactionReference in the (correctly IsTest-scoped) response -> still
//      confirmed:false/not-valid — the fix changes what population of transactions is searched,
//      never whether an unmatched reference confirms.
//   5. raw.IsTest in any casing of 'true' ('True' is Ozow's real .NET casing) -> IsTest=true sent;
//      any other string (e.g. '1', 'yes', '') -> NOT a test transaction, no IsTest param sent.
//
// FAILS ON: confirmNotification() never adding an IsTest param for a real IsTest='true'
// notification (the bug staying unfixed); adding IsTest=true unconditionally, which would be a
// no-op fix but is checked here as a positive requirement that a real-transaction request stays
// param-free; bypassing or weakening the Status==='Complete' check when IsTest is true (any
// widening of what counts as confirmed for test transactions specifically); a non-strict IsTest
// comparison (truthy-string shortcut) sending the param for values Ozow's docs don't define as
// 'true'.
//
// Run as: npx tsx contracts/checks/ozow-m1-f4/check-confirm-notification-istest-param.mjs

import { createOzowProvider } from '../../../lib/payments/ozow.ts';

let FAIL = false;
function fail(msg) {
  console.error(`FAIL: ${msg}`);
  FAIL = true;
}

const REAL_ENV = {
  OZOW_SANDBOX_SITE_CODE: 'TESTSITE001',
  OZOW_SANDBOX_PRIVATE_KEY: 'not-used-by-confirm',
  OZOW_SANDBOX_API_KEY: 'test-api-key-abc123',
};

// REPAIRED (live-beta-split F4): the provider is built for one gateway mode and the mode, not the
// notice's raw.IsTest, decides the query parameter. A sandbox provider always asks for IsTest=true
// (whatever the notice carries: absent, '1', 'yes' and '' included); a live provider never does, even
// when a notice claims IsTest='true' (such a notice is rejected earlier by the mode-mismatch rule in
// verifyNotification). Every case below states the mode it exercises; the Status, reference,
// casing and fail-closed assertions are unchanged.
const LIVE_ENV = {
  OZOW_SITE_CODE: 'LIVESITE001',
  OZOW_PRIVATE_KEY: 'not-used-by-confirm',
  OZOW_API_KEY: 'live-api-key-abc123',
};

function jsonResponse(body, ok = true, status = 200) {
  return {
    ok,
    status,
    async json() {
      return body;
    },
  };
}

function notificationWith(rawIsTest, overrides = {}) {
  return {
    reference: 'SAOC-2027-74NG1P6W9RKK',
    rawStatus: 'Complete',
    grossAmount: '0.01',
    grossAmountCents: 1,
    gatewayPaymentId: '34c3acfa-2618-410c-80d0-521a08190b82',
    sourceIp: null,
    sourceIpTrusted: null,
    raw: rawIsTest === undefined ? {} : { IsTest: rawIsTest },
    ...overrides,
  };
}

async function runCase(label, { notification, fetchImpl, expect }) {
  const calls = [];
  const wrappedFetch = async (url, init) => {
    calls.push({ url, init });
    return fetchImpl(url, init);
  };
  const mode = expect.sendsIsTestTrue ? 'sandbox' : 'live';
  const provider = createOzowProvider({ env: mode === 'live' ? LIVE_ENV : REAL_ENV, fetch: wrappedFetch, mode });
  const result = await provider.confirmNotification(notification);

  if (expect.confirmed !== undefined && result.confirmed !== expect.confirmed) {
    fail(`${label}: expected confirmed=${expect.confirmed}, got confirmed=${result.confirmed}`);
  }
  if (expect.reason !== undefined) {
    const actualReason = result.confirmed ? undefined : result.reason;
    if (actualReason !== expect.reason) {
      fail(`${label}: expected reason=${expect.reason}, got reason=${actualReason}`);
    }
  }
  if (calls.length === 0) {
    fail(`${label}: expected a fetch call but none was made`);
  } else {
    const url = String(calls[0].url);
    const hasIsTestTrue = /[?&]IsTest=true(&|$)/.test(url);
    if (expect.sendsIsTestTrue && !hasIsTestTrue) {
      fail(`${label}: expected IsTest=true in request URL, got: ${url}`);
    }
    if (!expect.sendsIsTestTrue && hasIsTestTrue) {
      fail(`${label}: expected NO IsTest param in request URL (real-transaction request must stay unchanged), got: ${url}`);
    }
  }
  return result;
}

// Case 1 — THE REAL BUG SCENARIO: IsTest='true', matching row with Status Complete -> confirmed.
await runCase('IsTest=true, matching Complete row -> confirmed:true (the reproduced bug)', {
  notification: notificationWith('true'),
  fetchImpl: async () =>
    jsonResponse([
      { TransactionReference: 'SAOC-2027-74NG1P6W9RKK', Status: 'Complete', Amount: '0.01' },
    ]),
  expect: { confirmed: true, sendsIsTestTrue: true },
});

// Case 2 — real transaction (IsTest absent) — request must be byte-identical to pre-fix
// behaviour: no IsTest param at all.
await runCase('IsTest absent (real transaction) -> no IsTest param sent, unaffected by fix', {
  notification: notificationWith(undefined),
  fetchImpl: async () =>
    jsonResponse([
      { TransactionReference: 'SAOC-2027-74NG1P6W9RKK', Status: 'Complete', Amount: '0.01' },
    ]),
  expect: { confirmed: true, sendsIsTestTrue: false },
});

// Case 2b — real transaction explicitly marked IsTest='false' -> same, no param.
await runCase("IsTest='false' explicitly -> no IsTest param sent", {
  notification: notificationWith('false'),
  fetchImpl: async () =>
    jsonResponse([
      { TransactionReference: 'SAOC-2027-74NG1P6W9RKK', Status: 'Complete', Amount: '0.01' },
    ]),
  expect: { confirmed: true, sendsIsTestTrue: false },
});

// Case 2c — real transaction whose status check fails (404) must still be rejected, unaffected
// by this fix (fail-closed preserved).
await runCase('IsTest absent, real transaction, status API 404s -> confirmed:false/not-valid (fail-closed preserved)', {
  notification: notificationWith(undefined),
  fetchImpl: async () => jsonResponse({}, false, 404),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: false },
});

// Case 2d — the mode decides, never the notice: a live provider sends no IsTest even when the
// notice claims IsTest='true', and a sandbox provider sends IsTest=true even when the notice says
// 'false' or carries nothing.
{
  const seen = [];
  const row = [{ TransactionReference: 'SAOC-2027-74NG1P6W9RKK', Status: 'Complete', Amount: '0.01' }];
  const fetchSpy = async (url) => { seen.push(String(url)); return jsonResponse(row); };
  await createOzowProvider({ env: LIVE_ENV, fetch: fetchSpy, mode: 'live' }).confirmNotification(notificationWith('true'));
  await createOzowProvider({ env: REAL_ENV, fetch: fetchSpy, mode: 'sandbox' }).confirmNotification(notificationWith('false'));
  await createOzowProvider({ env: REAL_ENV, fetch: fetchSpy, mode: 'sandbox' }).confirmNotification(notificationWith(undefined));
  if (/IsTest=/.test(seen[0] ?? '')) fail(`live provider sent an IsTest param because the notice claimed it: ${seen[0]}`);
  if (!/[?&]IsTest=true(&|$)/.test(seen[1] ?? '')) fail(`sandbox provider omitted IsTest=true for a notice saying false: ${seen[1]}`);
  if (!/[?&]IsTest=true(&|$)/.test(seen[2] ?? '')) fail(`sandbox provider omitted IsTest=true for a notice with no IsTest: ${seen[2]}`);
  if (!/siteCode=LIVESITE001/.test(seen[0] ?? '')) fail('live provider did not use the live site code');
}

// Case 3 — IsTest=true but the matched row's Status is NOT Complete -> the IsTest fix never
// bypasses the existing Status check.
await runCase('IsTest=true, matching row but Status Cancelled -> confirmed:false/not-valid', {
  notification: notificationWith('true'),
  fetchImpl: async () =>
    jsonResponse([
      { TransactionReference: 'SAOC-2027-74NG1P6W9RKK', Status: 'Cancelled', Amount: '0.01' },
    ]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});

// Case 4 — IsTest=true but no matching reference in the (correctly scoped) response -> still
// fails closed. Sending IsTest=true changes WHAT is searched, never whether an unmatched
// reference confirms.
await runCase('IsTest=true, no matching TransactionReference -> confirmed:false/not-valid', {
  notification: notificationWith('true'),
  fetchImpl: async () =>
    jsonResponse([{ TransactionReference: 'SOME-OTHER-REF', Status: 'Complete' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});

// Case 5 — Ozow's real notification posts .NET bool casing ('True', seen on beta 2026-10-15):
// every casing of 'true' must send IsTest=true.
for (const value of ['True', 'TRUE']) {
  await runCase(`IsTest='${value}' (Ozow's casing) -> IsTest=true sent`, {
    notification: notificationWith(value),
    fetchImpl: async () =>
      jsonResponse([
        { TransactionReference: 'SAOC-2027-74NG1P6W9RKK', Status: 'Complete', Amount: '0.01' },
      ]),
    expect: { confirmed: true, sendsIsTestTrue: true },
  });
}

// Case 5b — no truthy-string shortcut: anything that is not a casing of 'true' sends no param.
for (const value of ['1', 'yes', '']) {
  await runCase(`IsTest='${value}' (not a casing of 'true') -> no IsTest param sent`, {
    notification: notificationWith(value),
    fetchImpl: async () =>
      jsonResponse([
        { TransactionReference: 'SAOC-2027-74NG1P6W9RKK', Status: 'Complete', Amount: '0.01' },
      ]),
    expect: { confirmed: true, sendsIsTestTrue: false },
  });
}

// Case 7 — the live GetTransactionByReference response is camelCase (beta 2026-10-15), not the
// documented PascalCase: exactly the live shape must confirm, and every strictness property must
// hold for camelCase rows too.
const CAMEL_ROW = {
  transactionId: '34c3acfa-2618-410c-80d0-521a08190b82',
  transactionReference: 'SAOC-2027-74NG1P6W9RKK',
  amount: 0.01,
  status: 'Complete',
  statusMessage: 'Test transaction completed',
  subStatus: null,
  createdDate: '2026-10-15T14:52:00',
  paymentDate: '2026-10-15T14:52:30',
};
await runCase('camelCase live row, Complete -> confirmed:true', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([CAMEL_ROW]),
  expect: { confirmed: true, sendsIsTestTrue: true },
});
await runCase('camelCase row, status Cancelled -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, status: 'Cancelled' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('camelCase row, status "complete" (wrong case) -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, status: 'complete' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('camelCase row, other reference -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, transactionReference: 'SOME-OTHER-REF' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('two camelCase rows, one Cancelled, transactionId disambiguates -> confirmed:true', {
  notification: notificationWith('True'),
  fetchImpl: async () =>
    jsonResponse([
      { ...CAMEL_ROW, transactionId: 'other-attempt', status: 'Cancelled' },
      CAMEL_ROW,
    ]),
  expect: { confirmed: true, sendsIsTestTrue: true },
});
await runCase('two camelCase rows, transactionId matches neither -> confirmed:false/not-valid', {
  notification: notificationWith('True', { gatewayPaymentId: 'unknown-id' }),
  fetchImpl: async () =>
    jsonResponse([{ ...CAMEL_ROW, transactionId: 'a' }, { ...CAMEL_ROW, transactionId: 'b' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});

// Case 8 — a row carrying BOTH casings: equal values are accepted, conflicting values are
// ambiguous and must fail closed (never let one casing override the other).
const PASCAL_ROW = {
  TransactionId: CAMEL_ROW.transactionId,
  TransactionReference: CAMEL_ROW.transactionReference,
  Status: 'Complete',
};
await runCase('both casings present and equal -> confirmed:true', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, ...PASCAL_ROW }]),
  expect: { confirmed: true, sendsIsTestTrue: true },
});
await runCase('conflicting reference casings (camel matches) -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, ...PASCAL_ROW, TransactionReference: 'OTHER' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('conflicting reference casings (Pascal matches) -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () =>
    jsonResponse([{ ...CAMEL_ROW, ...PASCAL_ROW, transactionReference: 'OTHER' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('conflicting status casings (camel Complete) -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, ...PASCAL_ROW, Status: 'Cancelled' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('conflicting status casings (Pascal Complete) -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, ...PASCAL_ROW, status: 'Cancelled' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('conflicting transactionId casings on a SINGLE row -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () => jsonResponse([{ ...CAMEL_ROW, ...PASCAL_ROW, TransactionId: 'conflicting-id' }]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('conflicting row + different clean Complete row, same reference -> not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () =>
    jsonResponse([
      { ...CAMEL_ROW, ...PASCAL_ROW, TransactionId: 'conflicting-id' },
      { ...CAMEL_ROW, transactionId: 'other-attempt' },
    ]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('conflicting status row + matching clean Complete row (Pascal-only) -> not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () =>
    jsonResponse([
      { ...CAMEL_ROW, Status: 'Cancelled' },
      PASCAL_ROW,
    ]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});
await runCase('conflicting transactionId casings among two rows -> confirmed:false/not-valid', {
  notification: notificationWith('True'),
  fetchImpl: async () =>
    jsonResponse([
      { ...CAMEL_ROW, ...PASCAL_ROW, TransactionId: 'conflicting-id' },
      { ...CAMEL_ROW, transactionId: 'other-attempt', status: 'Cancelled' },
    ]),
  expect: { confirmed: false, reason: 'not-valid', sendsIsTestTrue: true },
});

// Case 6 — SECURITY REGRESSION GUARD: a forged notification (bad/mismatched Hash) must still be
// rejected by verifyNotification() regardless of IsTest, and must never reach confirmNotification()
// at all — this fix touches only confirmNotification()'s GetTransactionByReference call, never
// verifyNotification()'s hash check.
{
  const provider = createOzowProvider({ env: REAL_ENV, fetch: async () => { throw new Error('confirmNotification must never be reached for a forged notification'); } });
  const forgedBody = new URLSearchParams({
    SiteCode: 'TESTSITE001',
    TransactionId: 'oz-txn-1',
    TransactionReference: 'SAOC-2027-74NG1P6W9RKK',
    Amount: '0.01',
    Status: 'Complete',
    CurrencyCode: 'ZAR',
    IsTest: 'true',
    StatusMessage: '',
    Hash: 'deliberately-wrong-hash-value',
  }).toString();
  const result = await provider.verifyNotification({
    rawBody: forgedBody,
    headers: { get: () => null },
  });
  if (result.verified !== false) {
    fail('case 6: forged notification (bad Hash, IsTest=true) must be verified:false, got verified:true');
  } else if (result.reason !== 'signature-mismatch') {
    fail(`case 6: expected reason='signature-mismatch', got '${result.reason}'`);
  }
}

if (FAIL) {
  console.error('check-confirm-notification-istest-param.mjs: FAIL');
  process.exit(1);
}
console.log('check-confirm-notification-istest-param.mjs: PASS');
