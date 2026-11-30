// Regression test: every admin-facing email goes to BOTH brad@inunu.net and info@saoc.co.za,
// and the admin "Reissue vendor code" action emails the vendor the new code. The real source
// files are transpiled in memory; the Resend client, Firestore and every template are stubbed,
// so no email is sent and no network, SDK or secret is touched.
//   node --test scripts/checks/regressions/admin-email-recipients.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BOTH = ['brad@inunu.net', 'info@saoc.co.za'];

const ADMIN_NOTICE_SENDERS = [
  ['lib/vendor-application-admin-notice.ts', 'sendVendorApplicationAdminNoticeEmail'],
  ['lib/vendor-submission-admin-notice.ts', 'sendVendorSubmissionAdminNoticeEmail'],
  ['lib/vendor-payment-admin-notice.ts', 'sendVendorPaymentAdminNoticeEmail'],
  ['lib/contact-submission-admin-notice.ts', 'sendContactSubmissionAdminNotice'],
  ['lib/event-submission-admin-notice.ts', 'sendEventSubmissionAdminNotice'],
  ['lib/sponsor-enquiry-admin-notice.ts', 'sendSponsorEnquiryAdminNotice'],
  ['lib/ticket-sale-admin-notice.ts', 'sendTicketSaleAdminNotice'],
];

// Real modules loaded from disk; everything else must be an explicit stub.
const REAL = {
  '@/lib/admin-recipients': 'lib/admin-recipients.ts',
  '@/lib/vendor-admin-notify-recipients': 'lib/vendor-admin-notify-recipients.ts',
  './vendor-admin-notify-recipients': 'lib/vendor-admin-notify-recipients.ts',
  '@/lib/vendor-approval-confirmation': 'lib/vendor-approval-confirmation.ts',
  '@/lib/confirmation-email': null,
  '@/lib/vendor-registration-link': 'lib/vendor-registration-link.ts',
};

function makeLoader({ allowlist, extraStubs = {}, realOverrides = {} }) {
  const sent = [];
  const secretsStub = {
    getSecret: (name) => (name === 'ADMIN_EMAIL_ALLOWLIST' ? allowlist : undefined),
  };
  const stubs = {
    react: { createElement: (component, props) => ({ component, props }) },
    '@/lib/secrets': secretsStub,
    './secrets': secretsStub,
    '@/lib/email': {
      sendEmail: async (args) => {
        sent.push(args);
      },
      FORMS_FROM_ADDRESS: 'forms',
      TICKETS_FROM_ADDRESS: 'tickets',
      NOS_FORMS_FROM_ADDRESS: 'nos-forms',
    },
    '@/lib/site-hosts': { nosUrl: (p) => `https://nos.example${p}` },
    '@/lib/sponsor-enquiry': { sponsorLevelLabel: (level) => String(level) },
    '@/lib/show-title': { SHOW_TITLE: 'Show' },
    '@/lib/ticketing-test-mode': { withTestSubjectPrefix: (s) => s },
    '@/emails/VendorApprovalConfirmation': {
      __esModule: true,
      default: () => null,
      BOOTH_NUMBER_PENDING_LABEL: '',
      LOGISTICS_NOT_SPECIFIED_LABEL: '',
    },
    ...extraStubs,
  };
  const cache = new Map();

  function load(relPath) {
    if (cache.has(relPath)) return cache.get(relPath).exports;
    const code = ts.transpileModule(readFileSync(path.join(ROOT, relPath), 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
    }).outputText;
    const mod = { exports: {} };
    cache.set(relPath, mod);
    const resolve = (name) => {
      if (Object.hasOwn(realOverrides, name)) return realOverrides[name];
      if (Object.hasOwn(stubs, name)) return stubs[name];
      if (name.startsWith('@/emails/')) return { __esModule: true, default: () => null };
      if (Object.hasOwn(REAL, name) && REAL[name]) return load(REAL[name]);
      assert.fail(`Unapproved module: ${name} (from ${relPath})`);
    };
    vm.runInNewContext(
      code,
      { module: mod, exports: mod.exports, require: resolve, process: { env: {} }, Promise, Date, Map, Set, String, Array, Object },
      { filename: relPath, timeout: 5000 },
    );
    return mod.exports;
  }
  return { load, sent };
}

const genericInput = new Proxy(
  { positions: [], submittedAt: new Date(0), total: 0, quantity: 1 },
  { get: (target, key) => (key in target ? target[key] : 'x') },
);

test('shared resolver always includes both required addresses', () => {
  for (const allowlist of [undefined, '', 'brad@inunu.net', ' Other@Example.com ,, BRAD@inunu.net ']) {
    const { load } = makeLoader({ allowlist });
    const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
    const result = resolveAdminNoticeRecipients();
    for (const address of BOTH) assert.ok(result.includes(address), `${address} missing for ${allowlist}`);
    assert.equal(new Set(result).size, result.length, 'recipients must be deduplicated');
  }
});

test('the ADMIN_EMAIL_ALLOWLIST override still adds recipients', () => {
  const { load } = makeLoader({ allowlist: 'Extra@Example.com' });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  assert.deepEqual([...resolveAdminNoticeRecipients()], [...BOTH, 'extra@example.com']);
});

for (const [file, exportName] of ADMIN_NOTICE_SENDERS) {
  test(`${file} sends to both addresses even with an empty allowlist`, async () => {
    const { load } = makeLoader({ allowlist: undefined });
    const send = load(file)[exportName];
    assert.equal(typeof send, 'function', `${exportName} not exported from ${file}`);
    const calls = [];
    await send(genericInput, { mailer: { send: async (args) => void calls.push(args) } });
    assert.deepEqual(calls.map((call) => call.to).sort(), [...BOTH].sort());
  });
}

test('reconciliation alert goes to both addresses', async () => {
  const { load, sent } = makeLoader({
    allowlist: undefined,
    extraStubs: {
      'firebase-admin/firestore': {},
      '@/lib/firebase-admin': {},
      '@/emails/ReconciliationAlert': { __esModule: true, default: () => null },
      '@/lib/orders': { ORDERS_COLLECTION: 'orders' },
    },
  });
  const { sendReconciliationAlert } = load('lib/reconciliation.ts');
  await sendReconciliationAlert([
    { orderId: 'o1', buyerName: 'n', buyerEmail: 'b@example.com', amount: 1, m_payment_id: 'm' },
  ]);
  assert.equal(sent.length, 1, 'one send for all recipients');
  assert.deepEqual([...sent[0].to].sort(), [...BOTH].sort());
});

function loadReissueRoute({ sendFails = false, updateFails = false, contactEmail = 'vendor@example.com' } = {}) {
  const events = [];
  const updates = [];
  const sentToVendor = [];
  const snapshot = {
    exists: true,
    data: () => ({
      status: 'approved',
      businessName: 'Acme Orchids',
      contactPersonName: 'Pat',
      contactEmail,
    }),
  };
  const ref = { get: async () => snapshot, update: async (patch) => {
      if (updateFails) throw new Error('firestore down');
      events.push('write');
      updates.push(patch);
    },
  };
  const { load } = makeLoader({
    allowlist: undefined,
    extraStubs: {
      'next/server': {
        NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) },
        NextRequest: class {},
      },
      'firebase-admin/firestore': {
        FieldValue: { increment: (n) => ({ increment: n }) },
        Timestamp: { fromDate: (d) => d },
        getFirestore: () => ({ collection: () => ({ doc: () => ref }) }),
      },
      '@/lib/secrets': { getSecret: () => 'secret' },
      '@/lib/admin-auth': {
        getAdminSession: async () => ({ ok: true, decodedToken: {} }),
        hasCapability: () => true,
      },
      '@/lib/firebase-admin': { initAdmin: () => ({}) },
      '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => ({}) },
      '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'nos' },
      '@/lib/vendor-applications': { VENDOR_APPLICATIONS_COLLECTION: 'vendor_applications' },
      '@/lib/vendor-registration-code': {
        generateVendorRegistrationCodeId: () => '4821',
        normalizeVendorCodeName: (name) => name.toLowerCase().replace(/[^a-z0-9]/g, ''),
        VENDOR_REGISTRATION_CODE_DEFAULT_TTL_MS: 1000,
      },
      '@/lib/confirmation-email': {
        deliverConfirmationEmailAfterCommit: async (send, onError) => {
          try {
            await send();
          } catch (error) {
            onError(error);
          }
        },
      },
    },
    realOverrides: {
      '@/lib/vendor-approval-confirmation': {
        sendVendorApprovalConfirmationEmail: async (input) => {
          if (sendFails) throw new Error('resend down');
          events.push('email');
          sentToVendor.push(input);
        },
      },
    },
  });
  return { route: load('app/api/admin/vendors/applications/[id]/reissue-code/route.ts'), updates, sentToVendor, events };
}

const params = { params: Promise.resolve({ id: 'app1' }) };

test('reissue emails the vendor the new code and link', async () => {
  const { route, updates, sentToVendor } = loadReissueRoute();
  const response = await route.POST({}, params);
  assert.equal(response.status, 200);
  assert.equal(response.body.registrationCodeId, '4821');
  assert.equal(response.body.emailSent, true);
  assert.equal(updates.length, 1);
  assert.equal(sentToVendor.length, 1);
  assert.equal(sentToVendor[0].contactEmail, 'vendor@example.com');
  assert.equal(sentToVendor[0].registrationCode, '4821');
  assert.match(sentToVendor[0].registrationLink, /code=4821/);
  assert.ok(Object.values(updates[0]).every((value) => value !== undefined), 'no undefined in Firestore patch');
});

test('a failed reissue email is surfaced but the code is still reissued', async () => {
  const { route, updates } = loadReissueRoute({ sendFails: true });
  const response = await route.POST({}, params);
  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);
  assert.equal(response.body.emailSent, false);
  assert.ok(response.body.emailError);
  assert.equal(updates.length, 1);
});

test('a vendor with no contact email is reported as not emailed', async () => {
  const { route, sentToVendor } = loadReissueRoute({ contactEmail: '' });
  const response = await route.POST({}, params);
  assert.equal(response.body.emailSent, false);
  assert.equal(sentToVendor.length, 0);
});

test('a malformed allowlist entry is dropped from the recipients', () => {
  const { load } = makeLoader({ allowlist: 'not-an-email, ok@example.com, a@b' });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  assert.deepEqual([...resolveAdminNoticeRecipients()], [...BOTH, 'ok@example.com']);
});

test('one failing extra address does not fail the notice, a failing required one does', async () => {
  const { load } = makeLoader({ allowlist: 'extra@example.com' });
  const { sendToAllRecipients } = load('lib/admin-recipients.ts');
  const recipients = [...BOTH, 'extra@example.com'];
  await sendToAllRecipients(recipients, async (to) => {
    if (to === 'extra@example.com') throw new Error('bounced');
  });
  await assert.rejects(
    sendToAllRecipients(recipients, async (to) => {
      if (to === 'info@saoc.co.za') throw new Error('rate limited');
    }),
    /rate limited/,
  );
});

test('reissue sends no email when the Firestore write throws', async () => {
  const { route, sentToVendor, events } = loadReissueRoute({ updateFails: true });
  const response = await route.POST({}, params);
  assert.equal(response.status, 500);
  assert.equal(sentToVendor.length, 0);
  assert.deepEqual([...events], []);
});

test('reissue emails the vendor only AFTER the write', async () => {
  const { route, events } = loadReissueRoute();
  await route.POST({}, params);
  assert.deepEqual([...events], ['write', 'email']);
});
