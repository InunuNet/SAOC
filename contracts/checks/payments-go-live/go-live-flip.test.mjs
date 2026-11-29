// Go-live flip: the REAL flags (no stubs) must yield live tickets, a door that admits them and refuses
// test-stamped ones, Ozow IsTest=false, and a PayFast that refuses every hand-off.
//
// Run as: npx tsx --test contracts/checks/payments-go-live/go-live-flip.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createOzowProvider } from '../../../lib/payments/ozow.ts';
import { createPayfastProvider } from '../../../lib/payments/payfast.ts';
import { OZOW_SANDBOX_MODE, PAYFAST_SANDBOX_MODE } from '../../../lib/payments/sandbox-mode.ts';
import { isTicketingTestMode } from '../../../lib/ticketing-test-mode.ts';
import { decideTestTicketAdmission } from '../../../lib/checkin-test-ticket-guard.ts';
import { isIssuanceTestMode } from '../../../lib/ticket-issuance-mode.ts';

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
