#!/usr/bin/env node
// vendor-gated-registration-flow M4/A50 + A51 -- BEHAVIOURAL gate (route-runner harness).
// The source-shape checks (check-approval-mints-code-atomically.mjs, check-reissue-route-resets-lock.mjs)
// stay as extras; this one drives the REAL review and reissue-code routes against a record that
// already holds a stale code and a full lockout, then proves, on the stored record and at the REAL
// verify-code route, that:
//   - the code the route emailed or returned IS the code stored (never a discarded mint, never
//     the previously stored code, never a different fresh id);
//   - the previously stored code is refused and the new one redeems;
//   - all four lock-reset fields are cleared in the stored record.
//
// Run as:
//   NODE_OPTIONS="--require $PWD/contracts/harness/route-runner/preload.cjs" \
//     npx tsx contracts/checks/vendor-gated-registration-flow-m4/check-code-minting-and-lock-reset-behavioural.mjs

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applications } = require('../../../contracts/harness/route-runner/store.mjs');
const { sentEmails } = require('../../../contracts/harness/route-runner/fixture-approval-email.mjs');
const { cookieJar } = require('../../../contracts/harness/route-runner/fixture-next-headers.mjs');

const REVIEW = '../../../app/api/admin/vendors/applications/[id]/review/route.ts';
const REISSUE = '../../../app/api/admin/vendors/applications/[id]/reissue-code/route.ts';
const VERIFY = '../../../app/api/vendors/register/verify-code/route.ts';

// A mint is a random 4-digit code, so it can legitimately equal the stale code seeded into the
// record. That is a valid outcome of the route, not a defect, and "old code refused" is
// meaningless when old === new. The scenario is therefore re-run with the next stale code whenever
// the route's own mint equals the one seeded (bounded); the assertions are never loosened.
const STALE_CODES = ['1111', '2222', '3333', '4444', '5555', '6666'];
let STALE_CODE = STALE_CODES[0];
const NAME = 'Fynbos Pottery';
const failures = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); };

process.env.VENDOR_REGISTRATION_TOKEN_SECRET = 'test-secret-not-a-real-credential';

const { POST: reviewPost } = await import(REVIEW);
const { POST: reissuePost } = await import(REISSUE);
const { POST: verifyPost } = await import(VERIFY);

const stamp = () => ({ toDate: () => new Date() });
function seedLocked(id, status) {
  applications.clear();
  applications.set(id, {
    status,
    businessName: NAME,
    contactPersonName: 'Jane Vendor',
    contactEmail: 'jane@example.com',
    registrationCodeId: STALE_CODE,
    registrationCodeNameSlug: 'fynbospottery',
    registrationCodeExpiresAt: { toDate: () => new Date(Date.now() + 86_400_000) },
    registrationCodeFailedAttempts: 5,
    registrationCodeFailedAttemptTimes: [stamp(), stamp(), stamp()],
    registrationCodeDailyFailureTimes: [stamp(), stamp()],
    registrationCodeLockedAt: stamp(),
    registrationCodeGeneration: 3,
  });
  sentEmails.length = 0;
  cookieJar.clear();
}

async function verify(codeId, ip) {
  const res = await verifyPost(new Request('http://localhost/api/vendors/register/verify-code', {
    method: 'POST',
    headers: { 'x-forwarded-for': ip, 'content-type': 'application/json', host: 'beta.saoc.co.za' },
    body: JSON.stringify({ businessName: NAME, codeId }),
  }));
  return res.status;
}

function assertLockCleared(label, stored) {
  check(stored.registrationCodeFailedAttempts === 0, `${label}: registrationCodeFailedAttempts is ${JSON.stringify(stored.registrationCodeFailedAttempts)}, expected 0.`);
  check(Array.isArray(stored.registrationCodeFailedAttemptTimes) && stored.registrationCodeFailedAttemptTimes.length === 0, `${label}: registrationCodeFailedAttemptTimes is ${JSON.stringify(stored.registrationCodeFailedAttemptTimes)}, expected [].`);
  check(Array.isArray(stored.registrationCodeDailyFailureTimes) && stored.registrationCodeDailyFailureTimes.length === 0, `${label}: registrationCodeDailyFailureTimes is ${JSON.stringify(stored.registrationCodeDailyFailureTimes)}, expected [].`);
  check(stored.registrationCodeLockedAt === null, `${label}: registrationCodeLockedAt is ${JSON.stringify(stored.registrationCodeLockedAt)}, expected null.`);
  check(stored.registrationCodeGeneration === 4, `${label}: registrationCodeGeneration is ${stored.registrationCodeGeneration}, expected 4 (3 + 1).`);
}

async function assertRedeemsAndRevokes(label, issued, stored, ipBase) {
  check(typeof issued === 'string' && issued.length > 0 && issued !== STALE_CODE, `${label}: the issued code ${JSON.stringify(issued)} is missing or equals the previously stored code.`);
  check(stored.registrationCodeId === issued, `${label}: stored registrationCodeId ${JSON.stringify(stored.registrationCodeId)} is not the code issued to the vendor ${JSON.stringify(issued)}.`);
  if (typeof issued !== 'string' || !issued) return;
  cookieJar.clear();
  const ok = await verify(issued, `${ipBase}.1`);
  check(ok === 200, `${label}: the issued code did not redeem at verify-code (HTTP ${ok}).`);
  check(cookieJar.has('vendor_registration_session'), `${label}: redeeming the issued code set no session cookie.`);
  const old = await verify(STALE_CODE, `${ipBase}.2`);
  check(old !== 200, `${label}: the previously stored code "${STALE_CODE}" still redeems (HTTP ${old}).`);
}

// Approval of an application that already carries a stale code and a full lockout.
// Returns false when the route's own mint collided with the seeded stale code (re-run needed).
async function approvalScenario() {
  seedLocked('app-approve', 'pending');
  const res = await reviewPost(new Request('http://localhost/api/admin/vendors/applications/review', { method: 'POST', headers: { 'content-type': 'application/json', host: 'beta.saoc.co.za' }, body: JSON.stringify({ action: 'approve' }) }), { params: Promise.resolve({ id: 'app-approve' }) });
  if (sentEmails[0]?.registrationCode === STALE_CODE) return false;
  check(res.status === 200, `approve: HTTP ${res.status}, expected 200.`);
  const stored = applications.get('app-approve');
  check(sentEmails.length === 1, `approve: expected exactly 1 approval email, got ${sentEmails.length}.`);
  assertLockCleared('approve', stored);
  await assertRedeemsAndRevokes('approve', sentEmails[0]?.registrationCode, stored, '203.0.113');
  return true;
}

// Reissue on an approved, locked application.
async function reissueScenario() {
  seedLocked('app-reissue', 'approved');
  const res = await reissuePost(new Request('http://localhost/api/admin/vendors/applications/reissue-code', { method: 'POST', headers: { host: 'beta.saoc.co.za' } }), { params: Promise.resolve({ id: 'app-reissue' }) });
  const body = await res.json();
  if (body?.registrationCodeId === STALE_CODE) return false;
  check(res.status === 200, `reissue: HTTP ${res.status}, expected 200.`);
  const stored = applications.get('app-reissue');
  assertLockCleared('reissue', stored);
  await assertRedeemsAndRevokes('reissue', body?.registrationCodeId, stored, '198.51.100');
  return true;
}

// Runs a scenario, advancing the stale code on a mint collision. Each attempt uses a fresh
// store, so a discarded attempt leaves nothing behind.
async function withFreshStale(name, scenario) {
  for (const stale of STALE_CODES) {
    STALE_CODE = stale;
    if (await scenario()) return;
  }
  failures.push(`${name}: the route minted the seeded stale code on every one of ${STALE_CODES.length} attempts -- the generator is not random.`);
}

await withFreshStale('approve', approvalScenario);
await withFreshStale('reissue', reissueScenario);

if (failures.length > 0) {
  failures.forEach((f) => console.error(`FAIL: ${f}`));
  process.exit(1);
}
console.log('PASS (behavioural): approval and reissue store exactly the code they issue, that code redeems and the previous one is refused, and all four lock-reset fields plus the generation are updated on a locked record.');
process.exit(0);
