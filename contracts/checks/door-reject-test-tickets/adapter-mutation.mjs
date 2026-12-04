// F4 adapter mutation proof (live-beta-split restatement): each mutant of deploy-env, the adapters, the builders or
// the checkout route must be rejected by adapter-guard.mjs, and the unmutated controls must pass (so a broken
// harness cannot fake a kill).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCheckout, checkClientSafe, checkCoupling } from './adapter-guard.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const files = ['app/api/tickets/checkout/route.ts', 'lib/deploy-env.ts', 'lib/payments/ozow.ts', 'lib/payments/payfast.ts', 'lib/checkout-reservation.ts', 'lib/orders.ts'];
const original = Object.fromEntries(files.map((file) => [file, readFileSync(path.join(root, file), 'utf8')]));
const sub = (file, from, to) => (text) => { const next = text[file].replace(from, to); if (next === text[file]) throw new Error(`pattern not found in ${file}: ${from}`); return { ...text, [file]: next }; };
const R = 'app/api/tickets/checkout/route.ts', E = 'lib/deploy-env.ts', O = 'lib/payments/ozow.ts', P = 'lib/payments/payfast.ts';

const couplingMutants = [
  ['control', (t) => t, false, new Set()],
  ['stamp-always-false', sub(E, /(export function issuedInTestModeFor\(mode: GatewayMode\): boolean \{\n  )return mode === 'sandbox';/, '$1return false;'), true],
  ['stamp-inverted', sub(E, /(export function issuedInTestModeFor\(mode: GatewayMode\): boolean \{\n  )return mode === 'sandbox';/, "$1return mode !== 'sandbox';"), true],
  ['stamp-reads-env', sub(E, /(export function issuedInTestModeFor\(mode: GatewayMode\): boolean \{\n  )return mode === 'sandbox';/, "$1return mode === 'sandbox' || process.env.X === '1';"), true],
  ['override-allowed-on-live', sub(E, /(export function sandboxAmountOverrideAllowed\(mode: GatewayMode\): boolean \{\n  )return mode === 'sandbox';/, '$1return true;'), true],
  ['ozow-istest-decoupled', sub(E, /return mode === 'sandbox' \? 'true' : 'false';/, "return 'true';"), true],
  ['ozow-adapter-literal-istest', sub(O, /IsTest: ozowIsTestField\(mode\),/, "IsTest: 'true',"), true],
  ['ozow-adapter-local-constant', sub(O, /IsTest: ozowIsTestField\(mode\),/, 'IsTest: OZOW_IS_TEST,'), true],
  ['ozow-default-live', sub(O, /DEFAULT_OZOW_MODE: GatewayMode = 'sandbox'/, "DEFAULT_OZOW_MODE: GatewayMode = 'live'"), true],
  ['ozow-notice-istest-unchecked', sub(O, /ozowNoticeIsTestMatches\(mode, fields\.IsTest\)/, 'true'), true],
  ['payfast-default-live', sub(P, /deps\?\.mode \?\? 'sandbox'/, "deps?.mode ?? 'live'"), true],
  ['payfast-live-not-refused', sub(P, /if \(keyNames === null\) return \{ ok: false, reason: 'not-configured' \};/, ''), true],
  ['builders-default-stamp', sub('lib/checkout-reservation.ts', /const \{ issuedInTestMode \} = input;/, 'const issuedInTestMode = false;'), true],
  ['builder-input-optional', sub('lib/checkout-reservation.ts', /^(\s*)issuedInTestMode: boolean;/m, '$1issuedInTestMode?: boolean;'), true],
  ['comp-default-stamp', sub('lib/orders.ts', /const \{ issuedInTestMode \} = input;/, 'const issuedInTestMode = false;'), true],
  ['legacy-flag-module-returns', (t) => t, true, new Set(['lib/ticket-issuance-mode.ts'])],
];

const clientSafeMutants = [
  ['client-control', (t) => t, false],
  ['client-imports-ozow-adapter', sub(E, /^/, "import { createOzowProvider } from '@/lib/payments/ozow';\n"), true],
  ['client-imports-payfast-adapter', sub(E, /^/, "import { PAYFAST_ITN_HOSTS } from '@/lib/payments/payfast';\n"), true],
  ['client-imports-node-builtin', sub(E, /^/, "import { promises } from 'node:dns';\n"), true],
  ['client-dynamic-import-adapter', sub(E, /^/, "const lazy = () => import('@/lib/payments/payfast');\n"), true],
];

const checkoutMutants = [
  ['checkout-control', (t) => t, false],
  ['checkout-stamp-literal-false', sub(R, /issuedInTestMode: issuedInTestModeFor\(paymentMode\),/, 'issuedInTestMode: false,'), true],
  ['checkout-stamp-literal-true', sub(R, /issuedInTestMode: issuedInTestModeFor\(paymentMode\),/, 'issuedInTestMode: true,'), true],
  ['checkout-stamp-field-dropped', sub(R, /\n\s*issuedInTestMode: issuedInTestModeFor\(paymentMode\),/, ''), true],
  ['checkout-mode-from-host-flag-only', sub(R, /paymentModeFor\(env, process\.env\.LIVE_PAYMENTS_ENABLED\)/, "paymentModeFor('live', process.env.LIVE_PAYMENTS_ENABLED)"), true],
  ['checkout-mode-flag-forced', sub(R, /paymentModeFor\(env, process\.env\.LIVE_PAYMENTS_ENABLED\)/, "paymentModeFor(env, 'true')"), true],
  ['checkout-off-not-refused', sub(R, /if \(paymentMode === 'off'\) \{/, "if (paymentMode === 'never') {"), true],
  ['checkout-provider-ignores-mode', sub(R, /resolveProvider\(providerId, paymentMode\)/, "resolveProvider(providerId, 'sandbox')"), true],
  ['checkout-override-ungated', sub(R, /sandboxAmountOverrideAllowed\(paymentMode\) && \(await isOzowSandboxTestModeEnabled\(\)\)/, '(await isOzowSandboxTestModeEnabled())'), true],
  ['checkout-override-literal', sub(R, /resolveExpectedGatewayAmount\(providerId, [\w$]+\)/, 'resolveExpectedGatewayAmount(providerId, true)'), true],
  ['checkout-second-toggle-read', sub(R, /buildMultiReservationDocs\(\{/, 'buildMultiReservationDocs({ _read: await isOzowSandboxTestModeEnabled(),'), true],
  ['checkout-builder-literal-stamp', sub(R, /(buildMultiReservationDocs\(\{[\s\S]*?)issuedInTestMode: input\.issuedInTestMode,/, '$1issuedInTestMode: false,'), true],
];

let failed = false;
const report = (name, rejected, want) => { console.log(`${name}: ${rejected ? 'rejected' : 'accepted'} (want ${want ? 'rejected' : 'accepted'})`); if (rejected !== want) failed = true; };
for (const [name, mutate, want, present = new Set()] of couplingMutants) { const text = mutate({ ...original }); report(name, checkCoupling((file) => text[file], (file) => present.has(file)).length > 0, want); }
for (const [name, mutate, want] of checkoutMutants) { const text = mutate({ ...original }); report(name, checkCheckout((file) => text[file]).length > 0, want); }
for (const [name, mutate, want] of clientSafeMutants) { const text = mutate({ ...original }); report(name, checkClientSafe((file) => text[file]).length > 0, want); }
process.exit(failed ? 1 : 0);
