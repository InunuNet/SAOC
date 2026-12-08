#!/usr/bin/env node
// Real POST /api/vendors/stand-payment/initiate (in-memory fixtures only). Proves:
// (SEC-06) the stand order carries `issuedInTestMode`, a boolean own property. REPAIRED
// (live-beta-split F4): the stamp is the payment mode of the REQUEST ENVIRONMENT, not the admin
// toggle: beta host -> true, live host (launch flag on) -> false, whatever the toggle says. It holds
// on a first initiate and on a re-initiate after the toggle flips; a pending order is never
// re-initiated from the other environment; settlement keeps the field in both modes.
// (SEC-22 part) the 11th initiate from one client key inside the window is a 429 with the
// checkout wording, and a limited request reads no Firestore document.
//
// Run as:
//   NODE_OPTIONS="--require $PWD/contracts/harness/route-runner/preload.cjs" \
//     npx tsx contracts/checks/vendor-stand-sandbox-amount/check-issued-in-test-mode-and-limiter.mjs

import { createRequire } from 'node:module';
import { ageStandOrder, initiate, notify, rawInitiate, resetAll, seedSubmission, setTestMode, store } from './_harness.mjs';

const { setRequestHost } = createRequire(import.meta.url)('../../harness/route-runner/fixture-next-headers.mjs');

const failures = [];
const expect = (cond, msg) => { if (!cond) failures.push(msg); };
const ID = 'aB3dEfGh1234567890ZZ';
const MAX_ATTEMPTS = 10;
const GENERIC_REFUSAL = 'This payment link is no longer valid.';
const BETA = 'beta.saoc.co.za';
const LIVE = 'saoc.co.za';
const expectedFor = (host) => host !== LIVE;
// live-beta-split F5: a submission is stamped for its environment; unstamped reads as beta.
const stampFor = (host) => (host === LIVE ? 'live' : undefined);
const hasStamp = (order) => order !== undefined
  && Object.prototype.hasOwnProperty.call(order, 'issuedInTestMode')
  && typeof order.issuedInTestMode === 'boolean';

// Distinct client key per scenario so the shared in-memory limiter never interferes.
let clientCounter = 0;
const freshClient = () => ({ 'x-forwarded-for': `198.51.100.${++clientCounter}` });

const priorFlag = process.env.LIVE_PAYMENTS_ENABLED;
process.env.LIVE_PAYMENTS_ENABLED = 'true';

for (const host of [BETA, LIVE]) {
  for (const flag of [true, false]) {
    resetAll(); setRequestHost(host); setTestMode(flag); seedSubmission(ID, stampFor(host));
    const r = await initiate(ID, 'ozow', freshClient());
    expect(r.status === 200, `first initiate (${host}, toggle ${flag}): returned ${r.status}.`);
    expect(hasStamp(r.order), `first initiate (${host}, toggle ${flag}): order needs a boolean issuedInTestMode own property.`);
    expect(r.order?.issuedInTestMode === expectedFor(host), `first initiate (${host}, toggle ${flag}): stamp must be ${expectedFor(host)}, got ${r.order?.issuedInTestMode}.`);
  }
}

// Re-initiate in the same environment after the toggle flips: a new attempt, stamp not moved by the toggle.
for (const host of [BETA, LIVE]) {
  for (const [from, to] of [[true, false], [false, true]]) {
    resetAll(); setRequestHost(host); setTestMode(from); seedSubmission(ID, stampFor(host));
    const client = freshClient();
    const a = await initiate(ID, 'ozow', client);
    setTestMode(to);
    ageStandOrder(ID); // SEC-22: past the 30-minute in-flight window, so a retry is allowed
    const b = await initiate(ID, 'ozow', client);
    expect(b.status === 200 && b.order.attemptId !== a.order.attemptId, `re-initiate ${host} ${from}->${to}: must mint a new attempt.`);
    expect(hasStamp(b.order) && b.order.issuedInTestMode === expectedFor(host), `re-initiate ${host} ${from}->${to}: stamp must stay ${expectedFor(host)}, got ${b.order?.issuedInTestMode}.`);
  }
}

// Cross-environment re-initiate of a PENDING order. Sandbox never overwrites a live order: refused,
// order untouched. Live treats a sandbox order as absent (the vendor pays for real): replaced, the
// new attempt is stamped false.
{
  resetAll(); setRequestHost(LIVE); setTestMode(false); seedSubmission(ID, 'live');
  const client = freshClient();
  const a = await initiate(ID, 'ozow', client);
  seedSubmission(ID); // beta-visible record, so the refusal under test is the order's own
  ageStandOrder(ID); // past the SEC-22 in-flight window, so only the cross-environment guard can refuse
  setRequestHost(BETA);
  const b = await initiate(ID, 'ozow', client);
  const kept = store.vendorStandOrders.get(ID);
  expect(b.status === 403 && b.body?.error === GENERIC_REFUSAL, `live order re-initiated from beta: must be the cross-environment 403 '${GENERIC_REFUSAL}', got ${b.status} ${JSON.stringify(b.body)}.`);
  expect(kept?.issuedInTestMode === false && kept?.attemptId === a.order.attemptId, 'live order re-initiated from beta: the live order must be untouched.');
}
{
  resetAll(); setRequestHost(BETA); setTestMode(false); seedSubmission(ID);
  const client = freshClient();
  const a = await initiate(ID, 'ozow', client);
  seedSubmission(ID, 'live');
  setRequestHost(LIVE);
  const b = await initiate(ID, 'ozow', client);
  const now = store.vendorStandOrders.get(ID);
  expect(b.status === 200 && now?.issuedInTestMode === false && now?.attemptId !== a.order.attemptId, `sandbox order re-initiated on live: must be replaced by a live (false) attempt, got ${b.status} stamp ${now?.issuedInTestMode}.`);
}

// Settlement keeps the stamp (record-only: no refusal added, field not dropped), in both modes.
for (const host of [BETA, LIVE]) {
  resetAll(); setRequestHost(host); setTestMode(true); seedSubmission(ID, stampFor(host));
  const placed = await initiate(ID, 'ozow', freshClient());
  const sentCents = host === LIVE ? Math.round(placed.order.amount * 100) : 1;
  const code = await notify('ozow', { reference: placed.call.reference, rawStatus: 'paid', grossAmountCents: sentCents, gatewayPaymentId: 'gw-stamp-1' });
  expect(code === 200, `settlement (${host}): acknowledged 200, got ${code}.`);
  expect(store.vendorStandOrders.get(ID)?.status === 'paid', `settlement (${host}): order must settle on ${sentCents}c.`);
  expect(store.vendorStandOrders.get(ID)?.issuedInTestMode === expectedFor(host), `settlement (${host}): issuedInTestMode must survive settlement as ${expectedFor(host)}.`);
}
setRequestHost(BETA);
if (priorFlag === undefined) delete process.env.LIVE_PAYMENTS_ENABLED; else process.env.LIVE_PAYMENTS_ENABLED = priorFlag;

// Limiter: 10 allowed, the 11th is 429, and a limited request reads nothing.
resetAll(); setTestMode(false); seedSubmission(ID);
const limited = freshClient();
for (let i = 0; i < MAX_ATTEMPTS; i++) {
  const r = await rawInitiate(ID, limited);
  expect(r.status !== 429, `attempt ${i + 1} within the limit must not be 429.`);
}
let reads = 0;
// The route reads vendorSubmissions first, so a request refused before that reads nothing (the
// harness's own post-call order read is on vendorStandOrders and is deliberately not counted).
for (const name of ['vendorSubmissions', 'adminSettings']) {
  const map = store.getCollectionMap(name);
  const original = map.get.bind(map);
  map.get = (key) => { reads += 1; return original(key); };
}
const over = await rawInitiate(ID, limited);
expect(over.status === 429, `attempt ${MAX_ATTEMPTS + 1} must be 429, got ${over.status}.`);
expect(over.body?.error === 'Too many attempts. Please try again later.', `429 body must reuse the checkout wording, got ${JSON.stringify(over.body)}.`);
expect(reads === 0, `a limited request must do no Firestore read, saw ${reads}.`);
const other = await initiate(ID, 'ozow', freshClient());
expect(other.status !== 429, 'a different client key must not be limited.');

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  process.exit(1);
}
console.log('PASS: stand order stamps issuedInTestMode from the request environment (first and re-initiate, kept by settlement); initiate is rate-limited with no Firestore read when limited.');
