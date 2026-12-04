// Regression test (round2 BUG 14): the admin booth/payment decision must not clear a payment the
// gateway already recorded, and booth-number uniqueness must ignore case and stray whitespace.
// Real lib/vendor-payment.ts, no I/O.
//   node --test scripts/checks/regressions/vendor-payment-decision.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FILE = 'lib/vendor-payment.ts';

function loadDecide() {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, FILE), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  vm.runInNewContext(code, { module: loaded, exports: loaded.exports, require: () => ({}), Object, Number, String, Date }, { filename: FILE });
  return loaded.exports.decideVendorPaymentUpdate;
}

const decide = loadDecide();
const NOW = new Date('2027-01-06T14:30:00Z');
const EARLIER = new Date('2027-01-02T08:00:00Z');
const base = { currentStatus: 'approved', confirmedBy: 'admin@example.com', now: NOW, allocatedBoothNumbers: [] };

test('a booth-only update keeps a payment already recorded as received', () => {
  const result = decide({
    ...base,
    boothNumber: 'A12',
    currentPaymentReceived: true,
    currentPaymentConfirmedBy: 'ozow',
    currentPaymentConfirmedAt: EARLIER,
  });
  assert.equal(result.ok, true);
  // The patch is merged into the stored document, so leaving the keys out keeps them as stored.
  assert.equal(Object.hasOwn(result.patch, 'paymentConfirmedBy'), false);
  assert.equal(Object.hasOwn(result.patch, 'paymentConfirmedAt'), false);
});

test('a gateway-settled payment with no confirmer fields is not stamped with the admin', () => {
  const result = decide({ ...base, boothNumber: 'A12', currentPaymentReceived: true });
  assert.equal(Object.hasOwn(result.patch, 'paymentConfirmedBy'), false);
  assert.equal(Object.hasOwn(result.patch, 'paymentConfirmedAt'), false);
});

test('an explicit paymentReceived in the request still wins and is stamped by the caller', () => {
  const result = decide({
    ...base,
    boothNumber: 'A12',
    paymentReceived: false,
    currentPaymentReceived: true,
    currentPaymentConfirmedBy: 'ozow',
    currentPaymentConfirmedAt: EARLIER,
  });
  assert.equal(result.patch.paymentReceived, false);
  assert.equal(result.patch.paymentConfirmedBy, 'admin@example.com');
  assert.equal(result.patch.paymentConfirmedAt, NOW);
});

test('a booth-only update writes only the booth number, whatever payment is stored', () => {
  const stored = [
    { currentPaymentReceived: true },
    { currentPaymentReceived: false, currentPaymentConfirmedBy: 'adminA@example.com', currentPaymentConfirmedAt: EARLIER },
    {},
  ];
  for (const state of stored) {
    const result = decide({ ...base, boothNumber: 'A12', ...state });
    assert.equal(result.ok, true);
    assert.deepEqual(Object.keys(result.patch), ['boothNumber']);
    assert.equal(result.patch.boothNumber, 'A12');
  }
});

test('an explicit paymentReceived with nothing stored is stamped by the caller', () => {
  const result = decide({ ...base, boothNumber: 'A12', paymentReceived: true });
  assert.deepEqual(
    { ...result.patch },
    { boothNumber: 'A12', paymentReceived: true, paymentConfirmedBy: 'admin@example.com', paymentConfirmedAt: NOW },
  );
});

test('booth uniqueness ignores case and surrounding or repeated whitespace', () => {
  for (const typed of ['a12', ' A12 ', 'A12\t']) {
    const result = decide({ ...base, boothNumber: typed, allocatedBoothNumbers: ['A12'] });
    assert.equal(result.ok, false, `"${typed}" must collide with A12`);
  }
  assert.equal(decide({ ...base, boothNumber: 'A  1', allocatedBoothNumbers: ['a 1'] }).ok, false);
});

test('a genuinely different booth number is still accepted', () => {
  assert.equal(decide({ ...base, boothNumber: 'A13', allocatedBoothNumbers: ['A12'] }).ok, true);
});
