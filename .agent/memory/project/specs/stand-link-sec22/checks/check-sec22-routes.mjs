#!/usr/bin/env node
// SEC-22 route-level scenarios (spec stand-link-sec22, goldens/scenarios.md). Drives the REAL
// initiate route, the REAL payfast-itn route (and through it lib/vendor-stand-payment-notification.ts),
// the REAL resend-payment-link route and the NEW revoke-payment-link route, with only Firestore,
// gateway, mailer and admin auth faked by the route-runner harness. No server, no build, no
// network, no child process.
//
// Run from the repo root:
//   NODE_OPTIONS="--require $PWD/contracts/harness/route-runner/preload.cjs" \
//     npx tsx .agent/memory/project/specs/stand-link-sec22/checks/check-sec22-routes.mjs --case <name>
// Cases: in-flight, link, expired, late-paid, revoked-attempt, approval, unmatched, race, ledger,
//        overflow, link-race
//
// Needs FakeTimestamp.toMillis() in contracts/harness/route-runner/store.mjs (hunk H1 of the spec):
// real Firestore Timestamps have it and the in-flight window reads it.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Fails fast unless preload.cjs stubbed Firebase (and makes this a visible route-runner check for
// contracts/checks/live-write-guard).
import '../../../../../../contracts/harness/route-runner/require-preload.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// SEC22_REPO_ROOT lets a reviewer point the check at another checkout (the architect proved it red on main).
const ROOT = process.env.SEC22_REPO_ROOT ?? path.resolve(HERE, '../../../../../..');
const require = createRequire(path.join(ROOT, 'contracts/harness/route-runner/store.mjs'));
const harness = (name) => require(path.join(ROOT, 'contracts/harness/route-runner', name));
const repo = async (relative) => import(pathToFileURL(path.join(ROOT, relative)).href);

const { vendorSubmissions, vendorStandOrders, resetAllCollections, FakeTimestamp } = harness('store.mjs');
const {
  resetPaymentsFixture, initiateCalls, confirmNotificationCalls, setConfirmNotificationResult, payfastProvider,
} = harness('fixture-payments.mjs');
const { setActiveGateway } = harness('fixture-active-gateway.mjs');
const { setShowWindowFixture } = harness('fixture-show-window-lookup.mjs');
const { sentVendorPaymentConfirmations, resetVendorPaymentConfirmationFixture } = harness('fixture-vendor-payment-confirmation.mjs');
const { sentVendorPaymentAdminNotices, resetVendorPaymentAdminNoticeFixture } = harness('fixture-vendor-payment-admin-notice.mjs');
const { withExpectedAmount } = await import(pathToFileURL(path.join(ROOT, 'contracts/checks/_shared/with-expected-amount.mjs')).href);

const GENERIC = 'This payment link is no longer valid.';
const PENDING = "We're still waiting for payment confirmation. Please don't refresh or submit payment again.";
const TEST_SECRET = 'test-stand-payment-secret-not-real';
const ADMIN_EMAIL = 'reviewer@saoc.co.za';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
process.env.VENDOR_STAND_PAYMENT_TOKEN_SECRET = TEST_SECRET;
process.env.ADMIN_EMAIL_ALLOWLIST = 'admin-one@example.com';
delete process.env.FIXTURE_ADMIN_DENIED;
setShowWindowFixture({ startDate: new Date('2026-10-01T00:00:00Z'), endDate: new Date('2026-10-04T23:59:59Z') });

const failures = [];
function assert(condition, label) {
  if (!condition) failures.push(label);
}

const tokenModule = await repo('lib/vendor-stand-payment-token.ts');
const { POST: initiatePost } = withExpectedAmount(await repo('app/api/vendors/stand-payment/initiate/route.ts'));
const { POST: itnPost } = await repo('app/api/vendors/stand-payment/payfast-itn/route.ts');

let ipCounter = 0;
async function initiate(token, boothSize = 1) {
  ipCounter += 1; // a fresh client per call, so the per-IP limiter never decides an outcome here
  const res = await initiatePost(new Request('http://localhost/api/vendors/stand-payment/initiate', {
    method: 'POST',
    headers: { 'x-fah-client-ip': `198.51.100.${ipCounter}` },
    body: JSON.stringify({ token, boothSize }),
  }));
  return { status: res.status, body: await res.json() };
}

async function itn(payload) {
  const res = await itnPost(new Request('http://localhost/itn', { method: 'POST', body: JSON.stringify(payload) }));
  return { status: res.status };
}

function adminRequest(url) {
  return new Request(url, { method: 'POST', headers: { host: 'beta.saoc.co.za' } });
}

async function resend(id) {
  const { POST } = await repo('app/api/admin/vendors/[id]/resend-payment-link/route.ts');
  const res = await POST(adminRequest(`http://beta.saoc.co.za/api/admin/vendors/${id}/resend-payment-link`), { params: Promise.resolve({ id }) });
  const body = await res.json().catch(() => null);
  const token = body?.paymentUrl ? new URL(body.paymentUrl).searchParams.get('token') : null;
  return { status: res.status, body, token };
}

async function revoke(id) {
  const { POST } = await repo('app/api/admin/vendors/[id]/revoke-payment-link/route.ts');
  const res = await POST(adminRequest(`http://beta.saoc.co.za/api/admin/vendors/${id}/revoke-payment-link`), { params: Promise.resolve({ id }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function legacyToken(id, now = new Date()) {
  return tokenModule.mintVendorStandPaymentToken({ vendorSubmissionId: id, secret: TEST_SECRET, now }).token;
}

function nonceOf(token) {
  const result = tokenModule.verifyVendorStandPaymentToken({ token, secret: TEST_SECRET, now: new Date() });
  return result.ok ? result.nonce : null;
}

function seed(id) {
  vendorSubmissions.set(id, {
    status: 'approved',
    businessName: 'Fynbos Pottery',
    contactPersonName: 'Jane Vendor',
    contactEmail: 'jane@fynbospottery.example',
  });
}

function backdate(id, minutes) {
  const order = vendorStandOrders.get(id);
  order.createdAt = FakeTimestamp.fromDate(new Date(Date.now() - minutes * MIN));
}

function cents(order) {
  const value = order.expectedGatewayAmount ?? order.amount;
  return Math.round(value * 100);
}

const originalPayfastConfirm = payfastProvider.confirmNotification;

/** Runs `during` while the gateway is confirming, i.e. after the handler's pre-read and before its
 *  write transaction: the window in which a re-initiate or another settlement can land. */
function duringConfirm(during) {
  payfastProvider.confirmNotification = async (notification) => {
    payfastProvider.confirmNotification = originalPayfastConfirm;
    await during(notification);
    return originalPayfastConfirm.call(payfastProvider, notification);
  };
}

/** Holds every confirm call until `count` of them are in flight, so each delivery has passed its
 *  pre-read before any of them writes: two settlements genuinely racing. */
function holdConfirmsUntil(count) {
  const waiting = [];
  payfastProvider.confirmNotification = async (notification) => {
    await new Promise((release) => {
      waiting.push(release);
      if (waiting.length === count) {
        payfastProvider.confirmNotification = originalPayfastConfirm;
        for (const go of waiting) go();
      }
    });
    return originalPayfastConfirm.call(payfastProvider, notification);
  };
}

function ledgerOf(id) {
  const ledger = vendorStandOrders.get(id)?.supersededAttempts;
  return Array.isArray(ledger) ? ledger : [];
}

function ledgerEntries(count, minutesAgo) {
  return Array.from({ length: count }, (_, i) => ({
    attemptId: `old${String(i + 1).padStart(2, '0')}`,
    amount: 1450,
    expectedGatewayAmount: null,
    boothSize: 1,
    tier: 'regular',
    gateway: 'payfast',
    issuedInTestMode: true,
    createdAt: FakeTimestamp.fromDate(new Date(Date.now() - minutesAgo * MIN)),
    supersededAt: FakeTimestamp.fromDate(new Date(Date.now() - minutesAgo * MIN)),
    gatewayPending: null,
  }));
}

function reset() {
  resetAllCollections();
  resetPaymentsFixture();
  resetVendorPaymentConfirmationFixture();
  resetVendorPaymentAdminNoticeFixture();
  setActiveGateway('payfast');
  payfastProvider.confirmNotification = originalPayfastConfirm;
  delete process.env.FIXTURE_ADMIN_DENIED;
}

const cases = {
  // Double initiate, then an in-flight re-initiate after the 30-minute window.
  async 'in-flight'() {
    const id = 'sub-sec22-inflight';
    seed(id);
    const token = legacyToken(id);
    const first = await initiate(token, 1);
    assert(first.status === 200, `in-flight: first initiate expected 200, got ${first.status} ${JSON.stringify(first.body)}`);
    const attempt1 = vendorStandOrders.get(id)?.attemptId;
    const amount1 = vendorStandOrders.get(id)?.amount;
    const handOffs = initiateCalls.length;

    const second = await initiate(token, 1);
    assert(second.status === 409, `in-flight: a second initiate inside 30 minutes must be refused 409, got ${second.status}`);
    assert(second.body?.error === PENDING, `in-flight: the refusal must reuse the pending notice verbatim, got ${JSON.stringify(second.body)}`);
    assert(vendorStandOrders.get(id)?.attemptId === attempt1, 'in-flight: the refused initiate must not replace the open attempt');
    assert(initiateCalls.length === handOffs, 'in-flight: the refused initiate must not reach the gateway');

    backdate(id, 31);
    const third = await initiate(token, 2);
    assert(third.status === 200, `in-flight: after 31 minutes a re-initiate is allowed, got ${third.status} ${JSON.stringify(third.body)}`);
    const order = vendorStandOrders.get(id);
    assert(order?.attemptId && order.attemptId !== attempt1, 'in-flight: the re-initiate must mint a new attemptId');
    const ledger = Array.isArray(order?.supersededAttempts) ? order.supersededAttempts : [];
    const last = ledger.at(-1);
    assert(last?.attemptId === attempt1, `in-flight: the replaced attempt must be kept in supersededAttempts, got ${JSON.stringify(ledger)}`);
    assert(last?.boothSize === 1 && last?.amount === amount1 && last?.gateway === 'payfast', 'in-flight: the ledger entry keeps the replaced attempt\'s own terms');
    assert(Array.isArray(order?.paymentExceptions), 'in-flight: initiate writes paymentExceptions (carried forward) on every set');
    assert(!Object.values(order ?? {}).some((v) => v === undefined), 'in-flight: the written order has no undefined field');
  },

  // Supersede on resend, admin revoke, idempotent revoke, auth gate, legacy revoke.
  async link() {
    const id = 'sub-sec22-link';
    seed(id);
    const t0 = legacyToken(id);

    const r1 = await resend(id);
    assert(r1.status === 200 && r1.token, `link: resend expected 200 with a paymentUrl, got ${r1.status}`);
    const record1 = vendorSubmissions.get(id)?.standPaymentLink;
    assert(record1?.nonce === nonceOf(r1.token), 'link: resend must record the new link\'s nonce on the submission');
    assert(record1?.revokedAt === null && record1?.revokedBy === null, 'link: a fresh record has revokedAt and revokedBy null');
    assert(record1?.issuedBy === ADMIN_EMAIL, `link: the record names the admin who issued it, got ${JSON.stringify(record1?.issuedBy)}`);
    assert(record1?.expiresAt != null, 'link: the record stores the link expiry');

    const old = await initiate(t0, 1);
    assert(old.status === 403 && old.body?.error === GENERIC, `link: the superseded link must get the generic 403, got ${old.status} ${JSON.stringify(old.body)}`);
    assert(!vendorStandOrders.has(id), 'link: a superseded link writes no stand order');

    const fresh = await initiate(r1.token, 1);
    assert(fresh.status === 200, `link: the newest link must work, got ${fresh.status} ${JSON.stringify(fresh.body)}`);
    vendorStandOrders.delete(id);

    const ordersBefore = JSON.stringify([...vendorStandOrders.entries()]);
    const rv = await revoke(id);
    assert(rv.status === 200, `link: revoke expected 200, got ${rv.status} ${JSON.stringify(rv.body)}`);
    const record2 = vendorSubmissions.get(id)?.standPaymentLink;
    assert(record2?.nonce === record1?.nonce, 'link: revoke keeps the revoked link\'s nonce');
    assert(record2?.revokedAt != null && record2?.revokedBy === ADMIN_EMAIL, 'link: revoke stamps revokedAt and revokedBy');
    assert(JSON.stringify([...vendorStandOrders.entries()]) === ordersBefore, 'link: revoke never writes a stand order');
    const afterRevoke = await initiate(r1.token, 1);
    assert(afterRevoke.status === 403 && afterRevoke.body?.error === GENERIC, `link: a revoked link must get the generic 403, got ${afterRevoke.status}`);
    assert(!vendorStandOrders.has(id), 'link: a revoked link writes no stand order');

    const revokedAt = record2?.revokedAt;
    const again = await revoke(id);
    assert(again.status === 200, `link: a second revoke is still 200, got ${again.status}`);
    assert(vendorSubmissions.get(id)?.standPaymentLink?.revokedAt === revokedAt, 'link: a second revoke keeps the first revokedAt');

    const r2 = await resend(id);
    const afterResend = await initiate(r2.token, 1);
    assert(afterResend.status === 200, `link: a new link after revoke must work, got ${afterResend.status}`);

    process.env.FIXTURE_ADMIN_DENIED = '1';
    const before = JSON.stringify(vendorSubmissions.get(id)?.standPaymentLink);
    const denied = await revoke(id);
    delete process.env.FIXTURE_ADMIN_DENIED;
    assert(denied.status === 401, `link: revoke without an admin session must be 401, got ${denied.status}`);
    assert(JSON.stringify(vendorSubmissions.get(id)?.standPaymentLink) === before, 'link: a refused revoke changes nothing');

    const missing = await revoke('sub-does-not-exist');
    assert(missing.status === 404, `link: revoke of an unknown submission must be 404, got ${missing.status}`);

    const legacyId = 'sub-sec22-legacy';
    seed(legacyId);
    const legacy = legacyToken(legacyId);
    const lr = await revoke(legacyId);
    assert(lr.status === 200, `link: revoke of a legacy (record-less) submission must be 200, got ${lr.status}`);
    const lrec = vendorSubmissions.get(legacyId)?.standPaymentLink;
    assert(typeof lrec?.nonce === 'string' && lrec.nonce !== nonceOf(legacy) && lrec.revokedAt != null, 'link: legacy revoke writes a fresh revoked record');
    const legacyUse = await initiate(legacy, 1);
    assert(legacyUse.status === 403 && legacyUse.body?.error === GENERIC, `link: a legacy link is dead after revoke, got ${legacyUse.status}`);
  },

  async expired() {
    const id = 'sub-sec22-expired';
    seed(id);
    const token = legacyToken(id, new Date(Date.now() - 31 * DAY));
    const res = await initiate(token, 1);
    assert(res.status === 403 && res.body?.error === GENERIC, `expired: an expired link must get the generic 403, got ${res.status} ${JSON.stringify(res.body)}`);
    assert(!vendorStandOrders.has(id) && initiateCalls.length === 0, 'expired: nothing is written and the gateway is never called');
  },

  // Late paid ITN for a superseded attempt; then the second payment; replays; unknown attempt.
  async 'late-paid'() {
    const id = 'sub-sec22-late';
    seed(id);
    const token = legacyToken(id);
    await initiate(token, 1);
    const orderA = { ...vendorStandOrders.get(id) };
    const refA = initiateCalls.at(-1)?.reference;
    backdate(id, 31);
    const b = await initiate(token, 2);
    assert(b.status === 200, `late-paid: setup re-initiate expected 200, got ${b.status}`);
    const orderB = { ...vendorStandOrders.get(id) };
    const refB = initiateCalls.at(-1)?.reference;

    const paidA = await itn({ reference: refA, rawStatus: 'paid', grossAmountCents: cents(orderA), gatewayPaymentId: 'pf-a' });
    assert(paidA.status === 200, `late-paid: ITN A expected 200, got ${paidA.status}`);
    let order = vendorStandOrders.get(id);
    assert(order?.status === 'paid', `late-paid: a confirmed payment for the superseded attempt must settle the stand, got ${order?.status}`);
    assert(order?.attemptId === orderA.attemptId && order?.boothSize === 1 && order?.amount === orderA.amount, 'late-paid: the order takes the paying attempt\'s own terms');
    assert(order?.gatewayPaymentId === 'pf-a' && order?.settledFromEarlierAttempt === true, 'late-paid: settled-from-earlier flag and payment id are written');
    assert((order?.supersededAttempts ?? []).some((e) => e.attemptId === orderB.attemptId), 'late-paid: the replaced current attempt B moves into the ledger');
    assert(vendorSubmissions.get(id)?.paymentReceived === true, 'late-paid: the submission is marked paymentReceived');
    assert(sentVendorPaymentAdminNotices.length === 1 && !sentVendorPaymentAdminNotices[0].exception, 'late-paid: one normal admin payment notice');
    assert(sentVendorPaymentConfirmations.length === 1 && sentVendorPaymentConfirmations[0].boothSize === 1, 'late-paid: one vendor receipt on the paying attempt\'s booth size');

    const paidB = await itn({ reference: refB, rawStatus: 'paid', grossAmountCents: cents(orderB), gatewayPaymentId: 'pf-b' });
    assert(paidB.status === 200, `late-paid: ITN B expected 200, got ${paidB.status}`);
    order = vendorStandOrders.get(id);
    assert(order?.status === 'paid' && order?.attemptId === orderA.attemptId && order?.gatewayPaymentId === 'pf-a', 'late-paid: a second payment never re-settles or relabels the order');
    const ex = order?.paymentExceptions ?? [];
    assert(ex.length === 1 && ex[0].kind === 'duplicate' && ex[0].attemptId === orderB.attemptId && ex[0].gatewayPaymentId === 'pf-b' && ex[0].grossAmountCents === cents(orderB) && ex[0].provider === 'payfast',
      `late-paid: the second payment is recorded as one duplicate exception, got ${JSON.stringify(ex)}`);
    assert(sentVendorPaymentAdminNotices.length === 2 && sentVendorPaymentAdminNotices[1].exception === 'duplicate', 'late-paid: the admin is emailed about the duplicate');
    assert(sentVendorPaymentConfirmations.length === 1, 'late-paid: the vendor gets no second receipt');
    const confirmsAfterB = confirmNotificationCalls.length;

    await itn({ reference: refB, rawStatus: 'paid', grossAmountCents: cents(orderB), gatewayPaymentId: 'pf-b' });
    assert((vendorStandOrders.get(id)?.paymentExceptions ?? []).length === 1, 'late-paid: a gateway retry of the duplicate is not recorded twice');
    assert(sentVendorPaymentAdminNotices.length === 2, 'late-paid: a gateway retry of the duplicate sends no second email');
    assert(confirmNotificationCalls.length === confirmsAfterB, 'late-paid: an already-recorded duplicate is not confirmed again');

    await itn({ reference: refA, rawStatus: 'paid', grossAmountCents: cents(orderA), gatewayPaymentId: 'pf-a' });
    assert(confirmNotificationCalls.length === confirmsAfterB, 'late-paid: a replay of the settling notification makes no confirm call');
    assert((vendorStandOrders.get(id)?.paymentExceptions ?? []).length === 1 && sentVendorPaymentAdminNotices.length === 2, 'late-paid: a replay of the settling notification records nothing');

    setConfirmNotificationResult({ confirmed: false, reason: 'not-valid' });
    await itn({ reference: `VSO-${id}::00000000deadbeef`, rawStatus: 'paid', grossAmountCents: 100, gatewayPaymentId: 'pf-forged' });
    assert((vendorStandOrders.get(id)?.paymentExceptions ?? []).length === 1, 'late-paid: a payment the gateway does not confirm is never recorded');

    setConfirmNotificationResult({ confirmed: false, reason: 'request-failed' });
    const retry = await itn({ reference: `VSO-${id}::00000000cafef00d`, rawStatus: 'paid', grossAmountCents: 100, gatewayPaymentId: 'pf-later' });
    assert(retry.status === 503, `late-paid: a confirm that could not run asks the gateway to retry (503), got ${retry.status}`);

    setConfirmNotificationResult({ confirmed: true });
    await itn({ reference: `VSO-${id}::00000000cafef00d`, rawStatus: 'paid', grossAmountCents: 100, gatewayPaymentId: 'pf-later' });
    const ex2 = vendorStandOrders.get(id)?.paymentExceptions ?? [];
    assert(ex2.length === 2 && ex2[1].kind === 'duplicate' && ex2[1].attemptId === '00000000cafef00d', 'late-paid: a confirmed payment for an unknown attempt on a paid order is a recorded duplicate');
    assert(sentVendorPaymentAdminNotices.length === 3 && sentVendorPaymentAdminNotices[2].exception === 'duplicate', 'late-paid: and the admin is emailed');
  },

  // A payment started with a link that is revoked afterwards is real money and still settles.
  async 'revoked-attempt'() {
    const id = 'sub-sec22-revoked-attempt';
    seed(id);
    const r = await resend(id);
    const started = await initiate(r.token, 1);
    assert(started.status === 200, `revoked-attempt: setup initiate expected 200, got ${started.status}`);
    const order = { ...vendorStandOrders.get(id) };
    const ref = initiateCalls.at(-1)?.reference;
    const rv = await revoke(id);
    assert(rv.status === 200, `revoked-attempt: revoke expected 200, got ${rv.status}`);
    await itn({ reference: ref, rawStatus: 'paid', grossAmountCents: cents(order), gatewayPaymentId: 'pf-r' });
    assert(vendorStandOrders.get(id)?.status === 'paid', 'revoked-attempt: settlement ignores the link state; the payment settles');
    assert(sentVendorPaymentAdminNotices.length === 1 && !sentVendorPaymentAdminNotices[0].exception, 'revoked-attempt: one normal admin notice');
  },

  // Approval records the link before emailing it, so the emailed link is the current one and an
  // older (legacy) link for the same submission is superseded.
  async approval() {
    const { sentStandPaymentEmails } = harness('fixture-vendor-stand-payment-notice.mjs');
    sentStandPaymentEmails.length = 0;
    const id = 'sub-sec22-approval';
    vendorSubmissions.set(id, {
      status: 'under-review',
      businessName: 'Fynbos Pottery',
      contactPersonName: 'Jane Vendor',
      contactEmail: 'jane@fynbospottery.example',
      powerRequired: false,
    });
    const before = legacyToken(id);
    const { POST } = await repo('app/api/admin/vendors/[id]/review/route.ts');
    const res = await POST(new Request(`http://beta.saoc.co.za/api/admin/vendors/${id}/review`, {
      method: 'POST',
      headers: { host: 'beta.saoc.co.za', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'approve' }),
    }), { params: Promise.resolve({ id }) });
    assert(res.status === 200, `approval: approve expected 200, got ${res.status}`);
    const sent = sentStandPaymentEmails.at(-1);
    const emailed = sent?.paymentUrl ? new URL(sent.paymentUrl).searchParams.get('token') : null;
    assert(emailed, 'approval: the stand-payment email carries a link');
    const record = vendorSubmissions.get(id)?.standPaymentLink;
    assert(record?.nonce && record.nonce === nonceOf(emailed), 'approval: the emailed link is the recorded one');
    assert(record?.issuedBy === ADMIN_EMAIL && record?.revokedAt === null, 'approval: the record names the reviewer and is active');
    const ok = await initiate(emailed, 1);
    assert(ok.status === 200, `approval: the emailed link works, got ${ok.status}`);
    vendorStandOrders.delete(id);
    const stale = await initiate(before, 1);
    assert(stale.status === 403 && stale.body?.error === GENERIC, `approval: a link minted before approval is superseded, got ${stale.status}`);
  },

  // A confirmed payment for an attempt we never issued, while the stand is unpaid.
  async unmatched() {
    const id = 'sub-sec22-unmatched';
    seed(id);
    await initiate(legacyToken(id), 1);
    const before = { ...vendorStandOrders.get(id) };
    await itn({ reference: `VSO-${id}::ffffffffffffffff`, rawStatus: 'paid', grossAmountCents: cents(before), gatewayPaymentId: 'pf-u' });
    const order = vendorStandOrders.get(id);
    assert(order?.status === 'pending' && order?.attemptId === before.attemptId, 'unmatched: an unknown attempt never settles the stand');
    const ex = order?.paymentExceptions ?? [];
    assert(ex.length === 1 && ex[0].kind === 'unmatched' && ex[0].gatewayPaymentId === 'pf-u', `unmatched: recorded as one unmatched exception, got ${JSON.stringify(ex)}`);
    assert(sentVendorPaymentAdminNotices.length === 1 && sentVendorPaymentAdminNotices[0].exception === 'unmatched', 'unmatched: the admin is emailed');
    assert(sentVendorPaymentConfirmations.length === 0, 'unmatched: the vendor gets no receipt');
  },
  // Finding 1 (QA r1): the order changes while the gateway confirms. The transaction must act on
  // the fresh order, never return with zero writes for a confirmed payment.
  async race() {
    // Trigger 1: a re-initiate lands mid-confirm. A was current at the pre-read; in the transaction
    // it is superseded, so the stand is settled by adopting A on its own terms.
    const id = 'sub-sec22-race-reinit';
    seed(id);
    const token = legacyToken(id);
    await initiate(token, 1);
    const orderA = { ...vendorStandOrders.get(id) };
    const refA = initiateCalls.at(-1)?.reference;
    backdate(id, 31);
    let reinit = null;
    duringConfirm(async () => {
      reinit = await initiate(token, 2);
    });
    const paidA = await itn({ reference: refA, rawStatus: 'paid', grossAmountCents: cents(orderA), gatewayPaymentId: 'pf-race-a' });
    assert(paidA.status === 200, `race: ITN A expected 200, got ${paidA.status}`);
    assert(reinit?.status === 200, `race: the mid-confirm re-initiate must succeed, got ${reinit?.status}`);
    let order = vendorStandOrders.get(id);
    assert(order?.status === 'paid' && order?.attemptId === orderA.attemptId && order?.gatewayPaymentId === 'pf-race-a',
      `race: a payment confirmed while a re-initiate superseded it must still settle the stand (adoption), got ${JSON.stringify({ status: order?.status, attemptId: order?.attemptId })}`);
    assert(order?.settledFromEarlierAttempt === true && order?.boothSize === 1, 'race: adoption takes the paying attempt\'s own terms');
    assert(vendorSubmissions.get(id)?.paymentReceived === true, 'race: the submission is marked paymentReceived');
    assert(sentVendorPaymentAdminNotices.length === 1 && !sentVendorPaymentAdminNotices[0].exception, 'race: one normal admin payment notice');
    assert(sentVendorPaymentConfirmations.length === 1, 'race: one vendor receipt');

    // Trigger 2: two confirmed payments race (A superseded, B current); both pass the pre-read as
    // 'settle'. Exactly one settles; the other is recorded as a duplicate. Nothing is dropped.
    reset();
    const id2 = 'sub-sec22-race-double';
    seed(id2);
    const token2 = legacyToken(id2);
    await initiate(token2, 1);
    const firstOrder = { ...vendorStandOrders.get(id2) };
    const ref1 = initiateCalls.at(-1)?.reference;
    backdate(id2, 31);
    await initiate(token2, 2);
    const secondOrder = { ...vendorStandOrders.get(id2) };
    const ref2 = initiateCalls.at(-1)?.reference;
    holdConfirmsUntil(2);
    const both = await Promise.all([
      itn({ reference: ref1, rawStatus: 'paid', grossAmountCents: cents(firstOrder), gatewayPaymentId: 'pf-race-1' }),
      itn({ reference: ref2, rawStatus: 'paid', grossAmountCents: cents(secondOrder), gatewayPaymentId: 'pf-race-2' }),
    ]);
    assert(both.every((r) => r.status === 200), `race: both ITNs acknowledged 200, got ${both.map((r) => r.status)}`);
    assert(confirmNotificationCalls.length === 2, `race: both payments were confirmed, got ${confirmNotificationCalls.length} confirm calls`);
    order = vendorStandOrders.get(id2);
    const settledWith = order?.gatewayPaymentId;
    const other = settledWith === 'pf-race-1' ? 'pf-race-2' : 'pf-race-1';
    assert(order?.status === 'paid' && (settledWith === 'pf-race-1' || settledWith === 'pf-race-2'), `race: exactly one payment settles the stand, got ${order?.status} ${settledWith}`);
    const ex = order?.paymentExceptions ?? [];
    assert(ex.length === 1 && ex[0].kind === 'duplicate' && ex[0].gatewayPaymentId === other,
      `race: the losing confirmed payment is recorded once as a duplicate, got ${JSON.stringify(ex)}`);
    const kinds = sentVendorPaymentAdminNotices.map((n) => n.exception ?? 'paid').sort();
    assert(kinds.join(',') === 'duplicate,paid', `race: one paid notice and one duplicate notice, got ${kinds}`);
    assert(sentVendorPaymentConfirmations.length === 1, 'race: the vendor gets one receipt');

    // Trigger 3: an unknown-attempt payment (pre-read 'unmatched') races a settlement; in the
    // transaction the stand is paid, so it is recorded as a duplicate, not dropped.
    reset();
    const id3 = 'sub-sec22-race-unmatched';
    seed(id3);
    await initiate(legacyToken(id3), 1);
    const current = { ...vendorStandOrders.get(id3) };
    const currentRef = initiateCalls.at(-1)?.reference;
    duringConfirm(async () => {
      await itn({ reference: currentRef, rawStatus: 'paid', grossAmountCents: cents(current), gatewayPaymentId: 'pf-current' });
    });
    await itn({ reference: `VSO-${id3}::ffffffffffffffff`, rawStatus: 'paid', grossAmountCents: cents(current), gatewayPaymentId: 'pf-stray' });
    order = vendorStandOrders.get(id3);
    assert(order?.status === 'paid' && order?.gatewayPaymentId === 'pf-current', 'race: the current attempt settled the stand');
    const ex3 = order?.paymentExceptions ?? [];
    assert(ex3.length === 1 && ex3[0].kind === 'duplicate' && ex3[0].gatewayPaymentId === 'pf-stray',
      `race: the stray confirmed payment is recorded once as a duplicate, got ${JSON.stringify(ex3)}`);
    assert(sentVendorPaymentAdminNotices.filter((n) => n.exception === 'duplicate').length === 1, 'race: the admin is emailed once about the stray payment');
  },

  // Finding 3 (QA r1): an attempt the bank could still pay is never evicted from the ledger.
  async ledger() {
    // A cancelled attempt is over at the gateway: it is not carried into the ledger.
    const id = 'sub-sec22-ledger-cancel';
    seed(id);
    const token = legacyToken(id);
    await initiate(token, 1);
    const cancelled = { ...vendorStandOrders.get(id) };
    await itn({ reference: initiateCalls.at(-1)?.reference, rawStatus: 'cancelled', grossAmountCents: cents(cancelled), gatewayPaymentId: null });
    assert(vendorStandOrders.get(id)?.status === 'cancelled', 'ledger: setup, the attempt was cancelled');
    const again = await initiate(token, 1);
    assert(again.status === 200, `ledger: a cancelled attempt is replaceable at once, got ${again.status}`);
    assert(!ledgerOf(id).some((e) => e.attemptId === cancelled.attemptId), `ledger: a cancelled attempt is not carried forward, got ${JSON.stringify(ledgerOf(id).map((e) => e.attemptId))}`);

    // A full ledger of attempts the bank could still pay refuses the re-initiate (409, pending
    // notice), and changes nothing.
    reset();
    const full = 'sub-sec22-ledger-full';
    seed(full);
    const fullToken = legacyToken(full);
    await initiate(fullToken, 1);
    backdate(full, 31);
    vendorStandOrders.get(full).supersededAttempts = ledgerEntries(20, 60);
    const before = JSON.stringify(vendorStandOrders.get(full));
    const handOffs = initiateCalls.length;
    const refused = await initiate(fullToken, 1);
    assert(refused.status === 409 && refused.body?.error === PENDING, `ledger: a re-initiate that would evict a payable attempt is refused with the pending 409, got ${refused.status} ${JSON.stringify(refused.body)}`);
    assert(JSON.stringify(vendorStandOrders.get(full)) === before, 'ledger: the refused re-initiate changes nothing');
    assert(initiateCalls.length === handOffs, 'ledger: the refused re-initiate never reaches the gateway');

    // Attempts past the clearing window may go: the oldest is evicted, the replaced one is kept.
    vendorStandOrders.get(full).supersededAttempts = ledgerEntries(20, 5000);
    const replacedId = vendorStandOrders.get(full).attemptId;
    const evicting = await initiate(fullToken, 1);
    assert(evicting.status === 200, `ledger: with only expired attempts in the way the re-initiate succeeds, got ${evicting.status}`);
    const ids = ledgerOf(full).map((e) => e.attemptId);
    assert(ids.length === 20 && ids[0] === 'old02' && ids.at(-1) === replacedId, `ledger: the oldest expired attempt is evicted and the replaced one kept, got ${JSON.stringify(ids)}`);

    // A gateway-Pending report for a superseded attempt is kept on its ledger entry (hold not lost).
    reset();
    const held = 'sub-sec22-ledger-pending';
    seed(held);
    const heldToken = legacyToken(held);
    await initiate(heldToken, 1);
    const first = { ...vendorStandOrders.get(held) };
    const firstRef = initiateCalls.at(-1)?.reference;
    backdate(held, 31);
    await initiate(heldToken, 2);
    await itn({ reference: firstRef, rawStatus: 'pending', grossAmountCents: cents(first), gatewayPaymentId: null });
    const entry = ledgerOf(held).find((e) => e.attemptId === first.attemptId);
    assert(entry?.gatewayPending?.at && entry.gatewayPending.attemptId === first.attemptId,
      `ledger: the superseded attempt's Pending report is recorded on its ledger entry, got ${JSON.stringify(entry?.gatewayPending)}`);
    assert(vendorStandOrders.get(held)?.status === 'pending' && vendorStandOrders.get(held)?.gatewayPending == null,
      'ledger: a superseded attempt\'s Pending report never touches the current attempt');
  },

  // Finding 4 (QA r1): at the exception cap a confirmed payment is still kept and emailed once.
  async overflow() {
    const id = 'sub-sec22-overflow';
    seed(id);
    await initiate(legacyToken(id), 1);
    const order = vendorStandOrders.get(id);
    order.status = 'paid';
    order.gatewayPaymentId = 'pf-settled';
    order.paymentExceptions = Array.from({ length: 50 }, (_, i) => ({
      kind: 'duplicate', attemptId: `x${i}`, gatewayPaymentId: `pf-old-${i}`, grossAmountCents: 145000, provider: 'payfast', recordedAt: new Date(),
    }));
    const stray = { reference: `VSO-${id}::ffffffffffffffff`, rawStatus: 'paid', grossAmountCents: 145000, gatewayPaymentId: 'pf-51' };
    await itn(stray);
    const after = vendorStandOrders.get(id);
    assert(after?.paymentExceptions?.length === 50, 'overflow: the full list keeps its 50 entries');
    assert(after?.paymentExceptionsOverflow?.count === 1 && after.paymentExceptionsOverflow.keys?.length === 1,
      `overflow: the 51st confirmed payment is counted and keyed in the overflow, got ${JSON.stringify(after?.paymentExceptionsOverflow)}`);
    assert(sentVendorPaymentAdminNotices.length === 1 && sentVendorPaymentAdminNotices[0].exception === 'duplicate', 'overflow: the admin is emailed once');
    const confirms = confirmNotificationCalls.length;
    await itn(stray);
    await itn(stray);
    assert(confirmNotificationCalls.length === confirms, 'overflow: a gateway retry of the overflowed payment is recognised before any confirm call');
    assert(sentVendorPaymentAdminNotices.length === 1, 'overflow: a gateway retry never emails the admin again');
    assert(vendorStandOrders.get(id)?.paymentExceptionsOverflow?.count === 1, 'overflow: a gateway retry is not counted twice');
    await itn({ ...stray, gatewayPaymentId: 'pf-52' });
    assert(vendorStandOrders.get(id)?.paymentExceptionsOverflow?.count === 2 && sentVendorPaymentAdminNotices.length === 2,
      'overflow: a different payment past the cap is counted and emailed');
  },
  // Finding 8 (QA r1): a revoke or a newer link that commits while initiate is pricing and probing
  // the gateway (after its first submission read) refuses it inside the transaction.
  async 'link-race'() {
    const id = 'sub-sec22-link-race';
    seed(id);
    const r = await resend(id);
    const originalReadiness = payfastProvider.readiness;
    payfastProvider.readiness = (...args) => {
      payfastProvider.readiness = originalReadiness;
      const record = vendorSubmissions.get(id).standPaymentLink;
      vendorSubmissions.get(id).standPaymentLink = { ...record, revokedAt: FakeTimestamp.now(), revokedBy: ADMIN_EMAIL };
      return originalReadiness(...args);
    };
    let res;
    try {
      res = await initiate(r.token, 1);
    } finally {
      payfastProvider.readiness = originalReadiness;
    }
    assert(res.status === 403 && res.body?.error === GENERIC, `link-race: a link revoked mid-initiate must get the generic 403, got ${res.status} ${JSON.stringify(res.body)}`);
    assert(!vendorStandOrders.has(id), 'link-race: no stand order is written');
    assert(initiateCalls.length === 0, 'link-race: the gateway is never called');

    const r2 = await resend(id);
    payfastProvider.readiness = (...args) => {
      payfastProvider.readiness = originalReadiness;
      vendorSubmissions.get(id).standPaymentLink = { ...vendorSubmissions.get(id).standPaymentLink, nonce: 'f'.repeat(32) };
      return originalReadiness(...args);
    };
    try {
      res = await initiate(r2.token, 1);
    } finally {
      payfastProvider.readiness = originalReadiness;
    }
    assert(res.status === 403 && !vendorStandOrders.has(id), `link-race: a link replaced mid-initiate must get the generic 403, got ${res.status}`);
  },
};

const index = process.argv.indexOf('--case');
const chosen = index === -1 ? Object.keys(cases) : [process.argv[index + 1]];
for (const name of chosen) {
  if (!cases[name]) {
    console.error(`unknown case ${name}; known: ${Object.keys(cases).join(', ')}`);
    process.exit(2);
  }
  reset();
  try {
    await cases[name]();
  } catch (error) {
    failures.push(`${name}: threw ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failures.length > 0) {
  console.error(`FAIL: ${failures.length} failure(s).`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`PASS: ${chosen.join(', ')}`);
process.exit(0);
