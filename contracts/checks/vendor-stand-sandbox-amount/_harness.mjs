import { withExpectedAmount } from '../_shared/with-expected-amount.mjs';
// Shared setup for the F5 route-runner checks (not a check itself). Real initiate route, real
// ozow-itn / payfast-itn routes and real settlement handler; only Firestore, payments (fake
// providers) and mailers are fixtures. The Ozow Sandbox Test Mode flag is the real
// adminSettings/ozowSandboxTestMode doc in the in-memory store. No live data is touched.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const store = require('../../harness/route-runner/store.mjs');
export const payments = require('../../harness/route-runner/fixture-payments.mjs');
export const { setActiveGateway } = require('../../harness/route-runner/fixture-active-gateway.mjs');
const { setShowWindowFixture } = require('../../harness/route-runner/fixture-show-window-lookup.mjs');
const conf = require('../../harness/route-runner/fixture-vendor-payment-confirmation.mjs');
const notice = require('../../harness/route-runner/fixture-vendor-payment-admin-notice.mjs');
export const sentConfirmations = conf.sentVendorPaymentConfirmations;
export const sentAdminNotices = notice.sentVendorPaymentAdminNotices;

const initiateRoute = await import('../../../app/api/vendors/stand-payment/initiate/route.ts');
export const { POST: initiatePost } = withExpectedAmount(initiateRoute);
// Unwrapped route: one request is exactly one limiter attempt (the wrapper retries once on a stale price).
export const rawInitiatePost = initiateRoute.POST;
export const { POST: ozowItnPost } = await import('../../../app/api/vendors/stand-payment/ozow-itn/route.ts');
export const { POST: payfastItnPost } = await import('../../../app/api/vendors/stand-payment/payfast-itn/route.ts');
const { mintVendorStandPaymentToken } = await import('../../../lib/vendor-stand-payment-token.ts');

const SECRET = 'test-stand-payment-secret-not-real';
process.env.VENDOR_STAND_PAYMENT_TOKEN_SECRET = SECRET;
process.env.ADMIN_EMAIL_ALLOWLIST = 'admin-one@example.com';
process.env.SITE_URL = 'https://saoc.co.za';
setShowWindowFixture({ startDate: new Date('2026-10-01T00:00:00Z'), endDate: new Date('2026-10-04T23:59:59Z') });

export function resetAll() {
  store.resetAllCollections();
  payments.resetPaymentsFixture();
  conf.resetVendorPaymentConfirmationFixture();
  notice.resetVendorPaymentAdminNoticeFixture();
}

export function setTestMode(enabled) {
  const settings = store.getCollectionMap('adminSettings');
  if (enabled === null) settings.delete('ozowSandboxTestMode');
  else settings.set('ozowSandboxTestMode', { enabled });
}

// deployEnv: live-beta-split F5 stamps a submission for its environment. Unstamped = beta, so a
// live-host scenario seeds deployEnv 'live' or the route treats the record as nobody's here.
export function seedSubmission(id, deployEnv) {
  store.vendorSubmissions.set(id, {
    status: 'approved',
    businessName: 'Fynbos Pottery',
    contactPersonName: 'Jane Vendor',
    contactEmail: 'jane@fynbospottery.example',
    ...(deployEnv === undefined ? {} : { deployEnv }),
  });
}

// SEC-22: a fresh attempt blocks a re-initiate for 30 minutes; age the stored order past it.
const PAST_IN_FLIGHT_WINDOW_MS = 31 * 60 * 1000;
export function ageStandOrder(id) {
  store.vendorStandOrders.set(id, {
    ...store.vendorStandOrders.get(id),
    createdAt: store.FakeTimestamp.fromDate(new Date(Date.now() - PAST_IN_FLIGHT_WINDOW_MS)),
  });
}

// REPAIRED: the initiate route rate-limits per client IP (5 per window); one check makes more than
// five attempts, so each call presents its own address. This exercises the same route, unchanged.
let callCount = 0;
export async function initiate(id, gateway, headers = {}) {
  // A caller that names its own client key (the limiter checks) keeps it.
  if (!('x-forwarded-for' in headers) && !('x-fah-client-ip' in headers)) {
    headers = { ...headers, 'x-fah-client-ip': `203.0.113.${(callCount += 1) % 250 + 1}` };
  }
  setActiveGateway(gateway);
  const token = mintVendorStandPaymentToken({ vendorSubmissionId: id, secret: SECRET, now: new Date() }).token;
  const res = await initiatePost(new Request("http://localhost/api/vendors/stand-payment/initiate", { method: "POST", headers, body: JSON.stringify(({ token, boothSize: 1 })) }));
  const body = await res.json();
  return { status: res.status, body, call: payments.initiateCalls.at(-1), order: store.vendorStandOrders.get(id) };
}

export async function rawInitiate(id, headers) {
  setActiveGateway('ozow');
  const token = mintVendorStandPaymentToken({ vendorSubmissionId: id, secret: SECRET, now: new Date() }).token;
  const res = await rawInitiatePost(new Request('http://localhost/api/vendors/stand-payment/initiate', { method: 'POST', headers, body: JSON.stringify({ token, boothSize: 1 }) }));
  return { status: res.status, body: await res.json() };
}

export async function notify(gateway, payload) {
  const post = gateway === 'ozow' ? ozowItnPost : payfastItnPost;
  const res = await post(new Request("http://localhost/itn", { method: "POST", body: JSON.stringify(payload) }));
  return res.status;
}
