// F4 mutation proof: each mutant of the shipped source must make legacy-and-stamp.test.mjs FAIL.
// Usage: node contracts/checks/door-reject-test-tickets/mutation.mjs
// Copies the touched sources into .tmp/sandbox/door-mutants/<name>/, mutates one rule, runs the test
// with DOOR_TEST_ROOT pointing at the copy. Exit 0 only when every mutant is killed AND the
// unmutated copy passes (so a broken harness cannot report a false kill).
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const files = ['lib/checkin.ts', 'lib/checkin-day-policy.ts', 'lib/checkin-test-ticket-guard.ts', 'lib/tickets-constants.ts', 'lib/deploy-env.ts', 'lib/registration.ts', 'lib/checkout-reservation.ts', 'lib/orders.ts', 'lib/payments/pending-hold.ts', 'lib/phone.ts', 'lib/countries.ts', 'lib/country-dial-codes.ts', 'lib/booking-ref.ts'];
// live-beta-split F4: the stamp comes from lib/deploy-env.ts issuedInTestModeFor(paymentMode); the old
// sandbox-constant and admin-toggle mutants target modules that no longer exist and are replaced here.
const mutants = [
  { name: 'control', file: null },
  { name: 'guard-truthy-rule', file: 'lib/checkin-test-ticket-guard.ts', from: /input\.issuedInTestMode !== false/, to: 'input.issuedInTestMode === true' },
  { name: 'guard-never-rejects', file: 'lib/checkin-test-ticket-guard.ts', from: /input\.liveMode && /, to: 'false && ' },
  { name: 'stamp-always-false', file: 'lib/deploy-env.ts', from: /return mode === 'sandbox';\n\}\n\nexport function sandboxAmountOverrideAllowed/, to: "return false;\n}\n\nexport function sandboxAmountOverrideAllowed" },
  { name: 'stamp-always-true', file: 'lib/deploy-env.ts', from: /return mode === 'sandbox';\n\}\n\nexport function sandboxAmountOverrideAllowed/, to: "return true;\n}\n\nexport function sandboxAmountOverrideAllowed" },
  { name: 'amount-override-on-live', file: 'lib/deploy-env.ts', from: /export function sandboxAmountOverrideAllowed\(mode: GatewayMode\): boolean \{\n  return mode === 'sandbox';/, to: "export function sandboxAmountOverrideAllowed(mode: GatewayMode): boolean {\n  return true;" },
  { name: 'settlement-rewrites-order-marker', file: 'lib/orders.ts', from: /status: 'paid',\n      gatewayPaymentId: input\.gatewayPaymentId,/, to: "status: 'paid',\n      issuedInTestMode: false,\n      gatewayPaymentId: input.gatewayPaymentId," },
  { name: 'settlement-rewrites-position-marker', file: 'lib/orders.ts', from: /status: 'paid',\n        purchasedAt: input\.now,/, to: "status: 'paid',\n        issuedInTestMode: false,\n        purchasedAt: input.now," },
  { name: 'settlement-ignores-mode', file: 'lib/orders.ts', from: /if \(!orderModeMatches\(order\?\.issuedInTestMode, input\.mode\)\) \{/, to: 'if (false) {' },
  { name: 'builder-ignores-supplied-stamp', file: 'lib/checkout-reservation.ts', from: /const \{ issuedInTestMode \} = input;/g, to: 'const issuedInTestMode = false;' },
  { name: 'orders-ignores-supplied-stamp', file: 'lib/orders.ts', from: /const \{ issuedInTestMode \} = input;/, to: 'const issuedInTestMode = false;' },
];

let failed = false;
for (const mutant of mutants) {
  const dir = path.join(root, '.tmp/sandbox/door-mutants', mutant.name);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    cpSync(path.join(root, file), path.join(dir, file));
  }
  if (mutant.file) {
    const target = path.join(dir, mutant.file);
    const before = readFileSync(target, 'utf8');
    const after = before.replace(mutant.from, mutant.to);
    if (after === before) { console.error(`mutation ${mutant.name}: pattern not found`); failed = true; continue; }
    writeFileSync(target, after);
  }
  const run = spawnSync('node', ['--test', path.join(root, 'contracts/checks/door-reject-test-tickets/legacy-and-stamp.test.mjs')], { env: { ...process.env, DOOR_TEST_ROOT: dir }, encoding: 'utf8' });
  const killed = run.status !== 0;
  const expectKilled = mutant.name !== 'control';
  console.log(`${mutant.name}: ${killed ? 'tests failed' : 'tests passed'} (${expectKilled ? 'want fail' : 'want pass'})`);
  if (killed !== expectKilled) failed = true;
}
process.exit(failed ? 1 : 0);
