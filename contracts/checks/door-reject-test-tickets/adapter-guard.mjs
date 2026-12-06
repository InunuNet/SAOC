// F4 adapter guard (SEC-06), restated for live-beta-split F4. Static checks that tie the issuance stamp to what the
// payment adapters really do. The stamp, Ozow's IsTest and the amount override all derive from ONE payment mode
// (lib/deploy-env.ts), the checkout route derives that mode once from the request environment, and no hand-set
// sandbox constant or admin toggle can reach the stamp.
//   node adapter-guard.mjs coupling [root]      deploy-env, adapters and builders agree; the old flag modules are gone
//   node adapter-guard.mjs client-safe [root]   lib/deploy-env.ts imports no adapter, payments module or Node built-in
//   node adapter-guard.mjs checkout [root]      the route derives the mode once and feeds it to provider, override and stamp
// Exit 0 pass, 1 fail with reasons on stderr. adapter-mutation.mjs proves each check bites.
// The old `diff` mode pinned the branch diff of lib/payments to a sandbox-mode leaf that no longer exists; it is
// replaced by the legacy-modules-absent rule in `coupling` (a reintroduced hand-set flag module fails).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const OZOW = 'lib/payments/ozow.ts';
const PAYFAST = 'lib/payments/payfast.ts';
const DEPLOY_ENV = 'lib/deploy-env.ts';
const CHECKOUT = 'app/api/tickets/checkout/route.ts';
const LEGACY = ['lib/payments/sandbox-mode.ts', 'lib/ticket-issuance-mode.ts', 'lib/ticketing-test-mode.ts'];

// Body of `export function <name>(...) {...}` up to its first closing brace at column 0.
function fnBody(text, name) {
  const start = text.search(new RegExp(`export function ${name}\\(`));
  if (start < 0) return '';
  const end = text.indexOf('\n}', start);
  return end < 0 ? '' : text.slice(start, end + 2);
}

export function checkCoupling(read, exists = () => false) {
  const errors = [];
  const env = read(DEPLOY_ENV), ozow = read(OZOW), payfast = read(PAYFAST);
  const rule = (name, pattern) => { if (!pattern.test(fnBody(env, name))) errors.push(`${DEPLOY_ENV}: ${name} must be exactly the sandbox-only rule`); };
  rule('issuedInTestModeFor', /return mode === 'sandbox';/);
  rule('sandboxAmountOverrideAllowed', /return mode === 'sandbox';/);
  rule('ozowIsTestField', /return mode === 'sandbox' \? 'true' : 'false';/);
  for (const name of ['issuedInTestModeFor', 'sandboxAmountOverrideAllowed', 'ozowIsTestField']) {
    if (/process\.env|\bimport\b|\|\|/.test(fnBody(env, name))) errors.push(`${DEPLOY_ENV}: ${name} must read no env, import nothing and take no second input`);
  }
  if (!/IsTest: ozowIsTestField\(mode\),/.test(ozow)) errors.push(`${OZOW}: the initiate payload must send IsTest: ozowIsTestField(mode)`);
  if (/IsTest:\s*['"`]/.test(ozow) || /const OZOW_IS_TEST\b/.test(ozow)) errors.push(`${OZOW}: IsTest must not be a literal or a local constant`);
  if (!/const DEFAULT_OZOW_MODE: GatewayMode = 'sandbox';/.test(ozow)) errors.push(`${OZOW}: a provider built without a mode must be the sandbox one`);
  if (!/ozowNoticeIsTestMatches\(mode, fields\.IsTest\)/.test(ozow)) errors.push(`${OZOW}: the notice's IsTest must be checked against the provider mode`);
  if (!/const mode: GatewayMode = deps\?\.mode \?\? 'sandbox';/.test(payfast)) errors.push(`${PAYFAST}: a provider built without a mode must be the sandbox one`);
  if (!/if \(keyNames === null\) return \{ ok: false, reason: 'not-configured' \};/.test(payfast)) errors.push(`${PAYFAST}: initiate must refuse (not-configured) when the mode has no key names, i.e. live`);
  // Builders and the comp primitive take the stamp from the caller (required, never defaulted) and write it verbatim.
  const builders = read('lib/checkout-reservation.ts');
  if ((builders.match(/const \{ issuedInTestMode \} = input;/g) ?? []).length !== 2 || (builders.match(/^\s*issuedInTestMode: boolean;/gm) ?? []).length !== 2) errors.push('lib/checkout-reservation.ts: both builders must take a required issuedInTestMode: boolean and write it verbatim');
  const orders = read('lib/orders.ts');
  if (!/const \{ issuedInTestMode \} = input;/.test(orders) || !/^\s*issuedInTestMode: boolean;/m.test(orders)) errors.push('lib/orders.ts: createOrderWithPosition must take a required issuedInTestMode: boolean and write it verbatim');
  for (const file of LEGACY) if (exists(file)) errors.push(`${file}: the hand-set sandbox flag modules are retired and must not return`);
  return errors;
}

export function checkClientSafe(read) {
  const errors = [];
  const source = read(DEPLOY_ENV);
  for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*|require\(\s*)'([^']+)'/g)) {
    const spec = match[1];
    errors.push(`${DEPLOY_ENV}: imports ${spec}; the mode rules must stay a dependency-free leaf (no adapter, payments module or Node built-in)`);
  }
  return errors;
}

// Slice of `text` from the opening brace at `open` to its matching close brace.
function braceBlock(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && (depth -= 1) === 0) return text.slice(open, i + 1);
  }
  return '';
}

export function checkCheckout(read) {
  const errors = [];
  const route = read(CHECKOUT);
  const derivations = route.match(/const paymentMode = paymentModeFor\(env, process\.env\.LIVE_PAYMENTS_ENABLED\);/g) ?? [];
  if (derivations.length !== 1) errors.push(`${CHECKOUT}: the payment mode must be derived exactly once, as paymentModeFor(env, process.env.LIVE_PAYMENTS_ENABLED)`);
  if (!/const \{ env \} = await requestHostContext\(\);/.test(route)) errors.push(`${CHECKOUT}: env must come from requestHostContext()`);
  if (!/if \(paymentMode === 'off'\) \{/.test(route)) errors.push(`${CHECKOUT}: an 'off' payment mode must be refused before any read`);
  if (!/resolveProvider\(providerId, paymentMode\)/.test(route)) errors.push(`${CHECKOUT}: the provider must be built with resolveProvider(providerId, paymentMode)`);
  if (!/resolveGatewayForMode\(paymentMode\)/.test(route)) errors.push(`${CHECKOUT}: the gateway must be resolved for the payment mode`);
  const reads = (route.match(/isOzowSandboxTestModeEnabled\(\)/g) ?? []).length;
  if (reads !== 1) errors.push(`${CHECKOUT}: isOzowSandboxTestModeEnabled() is called ${reads} time(s), expected exactly 1`);
  const decl = route.match(/const ([A-Za-z_$][\w$]*) =\s*sandboxAmountOverrideAllowed\(paymentMode\) && \(await isOzowSandboxTestModeEnabled\(\)\);/);
  if (!decl) { errors.push(`${CHECKOUT}: the stored override flag must be read only behind sandboxAmountOverrideAllowed(paymentMode)`); return errors; }
  const id = decl[1].replace(/\$/g, '\\$');
  const reserveCall = route.indexOf('await reserveTicket({');
  const block = reserveCall < 0 ? '' : braceBlock(route, route.indexOf('{', reserveCall));
  if (!block) { errors.push(`${CHECKOUT}: reserveTicket({...}) call not found`); return errors; }
  if (!new RegExp(`\\bexpectedGatewayAmount:\\s*resolveExpectedGatewayAmount\\(providerId, ${id}\\),`).test(block)) errors.push(`${CHECKOUT}: the override argument must be ${decl[1]}, the gated read`);
  if (!/\bissuedInTestMode: issuedInTestModeFor\(paymentMode\),/.test(block) || (block.match(/\bissuedInTestMode:/g) ?? []).length !== 1) errors.push(`${CHECKOUT}: reserveTicket's issuedInTestMode must be issuedInTestModeFor(paymentMode), once`);
  const start = route.indexOf('buildMultiReservationDocs({');
  const builderBlock = start < 0 ? '' : braceBlock(route, route.indexOf('{', start));
  if (!/\bissuedInTestMode: input\.issuedInTestMode,/.test(builderBlock) || (builderBlock.match(/\bissuedInTestMode:/g) ?? []).length !== 1) errors.push(`${CHECKOUT}: buildMultiReservationDocs({...}) must pass issuedInTestMode: input.issuedInTestMode exactly once`);
  return errors;
}

if (process.argv[1]?.endsWith('adapter-guard.mjs')) {
  const [mode, arg] = process.argv.slice(2);
  const rootDir = path.resolve(arg ?? '.');
  const read = (file) => readFileSync(path.join(rootDir, file), 'utf8');
  const exists = (file) => existsSync(path.join(rootDir, file));
  let errors;
  if (mode === 'coupling') errors = checkCoupling(read, exists);
  else if (mode === 'checkout') errors = checkCheckout(read);
  else if (mode === 'client-safe') errors = checkClientSafe(read);
  else { console.error('usage: adapter-guard.mjs coupling|client-safe|checkout [root]'); process.exit(2); }
  for (const error of errors) console.error(error);
  process.exit(errors.length ? 1 : 0);
}
