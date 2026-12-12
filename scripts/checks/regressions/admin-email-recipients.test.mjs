// Regression test: every admin-facing email goes to brad@inunu.net plus Lee-Ann's address for the
// site it concerns (2027national@gmail.com for NOS, info@saoc.co.za for SAOC),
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
const NOS_TO = ['brad@inunu.net', '2027national@gmail.com'];
const SAOC_TO = ['brad@inunu.net', 'info@saoc.co.za'];
const EVERYONE = ['brad@inunu.net', '2027national@gmail.com', 'info@saoc.co.za'];
// Signature change (F5): the resolver takes the request environment. These rows asserted the full
// list, which is the live behaviour, so they pass live.
const LIVE = { env: 'live' };

// [file, export, input override (or null), expected recipients]
const ADMIN_NOTICE_SENDERS = [
  ['lib/vendor-application-admin-notice.ts', 'sendVendorApplicationAdminNoticeEmail', null, NOS_TO],
  ['lib/vendor-submission-admin-notice.ts', 'sendVendorSubmissionAdminNoticeEmail', null, NOS_TO],
  ['lib/vendor-payment-admin-notice.ts', 'sendVendorPaymentAdminNoticeEmail', null, NOS_TO],
  ['lib/ticket-sale-admin-notice.ts', 'sendTicketSaleAdminNotice', null, NOS_TO],
  ['lib/event-submission-admin-notice.ts', 'sendEventSubmissionAdminNotice', null, SAOC_TO],
  ['lib/contact-submission-admin-notice.ts', 'sendContactSubmissionAdminNotice', { site: 'nos' }, NOS_TO],
  ['lib/contact-submission-admin-notice.ts', 'sendContactSubmissionAdminNotice', { site: 'saoc' }, SAOC_TO],
  ['lib/contact-submission-admin-notice.ts', 'sendContactSubmissionAdminNotice', { site: undefined }, EVERYONE],
  ['lib/contact-submission-admin-notice.ts', 'sendContactSubmissionAdminNotice', { site: 'spoofed' }, EVERYONE],
  ['lib/sponsor-enquiry-admin-notice.ts', 'sendSponsorEnquiryAdminNotice', { doc: { source: 'nos' } }, NOS_TO],
  ['lib/sponsor-enquiry-admin-notice.ts', 'sendSponsorEnquiryAdminNotice', { doc: { source: 'saoc' } }, SAOC_TO],
  ['lib/sponsor-enquiry-admin-notice.ts', 'sendSponsorEnquiryAdminNotice', { doc: { source: null } }, EVERYONE],
];

// Real modules loaded from disk; everything else must be an explicit stub.
const REAL = {
  '@/lib/vendor-code-reissue': 'lib/vendor-code-reissue.ts',
  '@/lib/admin-review-transaction': 'lib/admin-review-transaction.ts',
  '@/lib/admin-recipients': 'lib/admin-recipients.ts',
  '@/lib/vendor-admin-notify-recipients': 'lib/vendor-admin-notify-recipients.ts',
  './vendor-admin-notify-recipients': 'lib/vendor-admin-notify-recipients.ts',
  './fixture-route-guard': 'lib/fixture-route-guard.ts',
  '@/lib/vendor-approval-confirmation': 'lib/vendor-approval-confirmation.ts',
  '@/lib/confirmation-email': null,
  '@/lib/vendor-registration-link': 'lib/vendor-registration-link.ts',
  '@/lib/site-hosts': 'lib/site-hosts.ts',
  // Pure (host name to environment and origins, no I/O, no imports), so the real module is loaded.
  '@/lib/deploy-env': 'lib/deploy-env.ts',
  './deploy-env': 'lib/deploy-env.ts',
  '@/lib/mail-origins': 'lib/mail-origins.ts',
};

function makeLoader({ allowlist, extraStubs = {}, realOverrides = {}, env = {}, realSiteHosts = false }) {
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
    // Reads request headers, so it is stubbed with the fixed origins of the environment under test
    // (live) instead of being loaded.
    '@/lib/request-origins': {
      requestOrigins: () => ({ env: 'live', saoc: 'https://saoc.test', nos: 'https://nos.test' }),
    },
    // Reads the request headers to decide which environment a record belongs to; stubbed as the
    // environment under test (every fixture record is visible to it).
    '@/lib/admin-record-env': { formRecordVisibleToRequest: () => true },
    '@/lib/request-deploy-env': { hostContextOfHeaders: () => ({ env: 'live', site: 'saoc' }) },
    '@/lib/sponsor-enquiry': { sponsorLevelLabel: (level) => String(level) },
    '@/lib/show-title': { SHOW_TITLE: 'Show' },
    '@/emails/VendorApprovalConfirmation': {
      __esModule: true,
      default: () => null,
      BOOTH_NUMBER_PENDING_LABEL: '',
      LOGISTICS_NOT_SPECIFIED_LABEL: '',
    },
    ...extraStubs,
  };
  if (realSiteHosts) delete stubs['@/lib/site-hosts'];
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
      { module: mod, exports: mod.exports, require: resolve, process: { env }, URL, Promise, Date, Map, Set, String, Array, Object },
      { filename: relPath, timeout: 5000 },
    );
    return mod.exports;
  }
  return { load, sent };
}

const genericInput = new Proxy(
  { positions: [], submittedAt: new Date(0), total: 0, quantity: 1, env: 'live' },
  { get: (target, key) => (key in target ? target[key] : 'x') },
);

test('shared resolver always includes the required addresses of the site', () => {
  const cases = [['nos', NOS_TO], ['saoc', SAOC_TO], ['both', EVERYONE]];
  for (const allowlist of [undefined, '', 'brad@inunu.net', ' Other@Example.com ,, BRAD@inunu.net ']) {
    const { load } = makeLoader({ allowlist });
    const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
    for (const [site, required] of cases) {
      const result = resolveAdminNoticeRecipients(site, [], LIVE);
      for (const address of required) assert.ok(result.includes(address), `${address} missing for ${site}`);
      assert.equal(new Set(result).size, result.length, 'recipients must be deduplicated');
    }
  }
});

test('a NOS notice never reaches the SAOC inbox and a SAOC notice never reaches the NOS inbox', () => {
  const { load } = makeLoader({ allowlist: undefined });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], LIVE)], NOS_TO);
  assert.deepEqual([...resolveAdminNoticeRecipients('saoc', [], LIVE)], SAOC_TO);
});

test('an unrecognised site fails safe to every required address', () => {
  const { load } = makeLoader({ allowlist: undefined });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  for (const site of ['spoofed', undefined, null, '']) {
    assert.deepEqual([...resolveAdminNoticeRecipients(site, [], LIVE)], EVERYONE);
  }
});

test('the ADMIN_EMAIL_ALLOWLIST override still adds recipients', () => {
  const { load } = makeLoader({ allowlist: 'Extra@Example.com' });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], LIVE)], [...NOS_TO, 'extra@example.com']);
  assert.deepEqual([...resolveAdminNoticeRecipients('saoc', [], LIVE)], [...SAOC_TO, 'extra@example.com']);
});

test('a request host only counts as NOS when it is exactly the configured NOS host', () => {
  const { load } = makeLoader({
    allowlist: undefined,
    env: { NEXT_PUBLIC_NOS_SITE_URL: 'https://nos.saoc.co.za' },
    realSiteHosts: true,
  });
  const { siteForHost } = load('lib/site-hosts.ts');
  const cases = [
    ['nos.saoc.co.za', 'nos'],
    ['NOS.SAOC.CO.ZA', 'nos'],
    ['nos.saoc.co.za:443', 'nos'],
    ['evil.example, nos.saoc.co.za', 'saoc'],
    ['xnos.saoc.co.za', 'saoc'],
    ['nos.saoc.co.za.evil.example', 'saoc'],
    ['nos.attacker.example', 'saoc'],
    ['saoc.co.za', 'saoc'],
    ['', 'saoc'],
    [null, 'saoc'],
  ];
  for (const [host, expected] of cases) assert.equal(siteForHost(host), expected, String(host));
});

// Golden env-vectors H16 and H26 (amended 5 Dec): a present, well-formed name outside the table is
// a disagreement, not an abstention, and two listed sites also disagree. Either gives env unknown
// and site null, so an attacker-supplied forwarded name can never SELECT a site or a recipient list.
test('a forwarded host list that mixes in an unknown or a second site selects nothing', () => {
  const { load } = makeLoader({
    allowlist: undefined,
    env: { NEXT_PUBLIC_NOS_SITE_URL: 'https://nos.saoc.co.za' },
    realSiteHosts: true,
  });
  const { siteForHost } = load('lib/site-hosts.ts');
  const { hostContext } = load('lib/deploy-env.ts');
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  const whollyUnknown = 'unknown.example';
  const unknownContext = hostContext({ forwardedHost: whollyUnknown, hostedRuntime: false });
  assert.equal(unknownContext.env, 'unknown');
  assert.equal(unknownContext.site, null);
  const unknownSite = siteForHost(whollyUnknown);
  // From F5 the resolver takes the environment: an unknown one gets nobody at all.
  const unknownRecipients = [...resolveAdminNoticeRecipients(unknownSite, [], { env: unknownContext.env })];
  assert.deepEqual(unknownRecipients, []);
  for (const forwarded of [
    'nos.saoc.co.za, evil.example',
    'evil.example, nos.saoc.co.za',
    'saoc.co.za, nos.saoc.co.za',
    'nos.saoc.co.za, saoc.co.za',
  ]) {
    const context = hostContext({ forwardedHost: forwarded, hostedRuntime: false });
    assert.equal(context.env, 'unknown', forwarded);
    assert.equal(context.site, null, forwarded);
    const site = siteForHost(forwarded);
    assert.equal(site, unknownSite, forwarded);
    assert.deepEqual([...resolveAdminNoticeRecipients(site, [], { env: context.env })], unknownRecipients, forwarded);
  }
});

test('the allowlist can never put the other site\'s Lee-Ann address on a notice', () => {
  const { load } = makeLoader({ allowlist: '2027national@gmail.com, INFO@saoc.co.za, extra@example.com' });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  assert.deepEqual([...resolveAdminNoticeRecipients('nos', [], LIVE)], [...NOS_TO, 'extra@example.com']);
  assert.deepEqual([...resolveAdminNoticeRecipients('saoc', [], LIVE)], [...SAOC_TO, 'extra@example.com']);
  assert.deepEqual([...resolveAdminNoticeRecipients('both', [], LIVE)], [...EVERYONE, 'extra@example.com']);
  assert.deepEqual(
    [...resolveAdminNoticeRecipients('nos', ['info@saoc.co.za'], LIVE)],
    [...NOS_TO, 'extra@example.com'],
  );
});

test('contact and sponsor routes derive the site from the forwarded host, never a literal or the body', () => {
  const HOST_EXPR = /siteForHost\(\s*request\.headers\.get\('x-forwarded-host'\)\s*\?\?\s*request\.headers\.get\('host'\)\s*\)/;
  const contact = readFileSync(path.join(ROOT, 'app/api/contact/route.ts'), 'utf8');
  assert.match(contact, HOST_EXPR);
  assert.match(contact, /const site = siteForHost/);
  // Re-pinned (F5): the same property, that `site` is passed as the derived local, now followed by the
  // request environment `env: formEnv.env`. Mutation: `site: 'nos',` (a literal) no longer matches.
  // Re-pinned again (courtesy mail budget): the call now also passes the budgeted `{ mailer }` as its
  // second argument; `site,` and `env: formEnv.env` must still end the first (input) object.
  assert.match(
    contact,
    /sendContactSubmissionAdminNotice\(\s*\{[^}]*\bsite,\s*env:\s*formEnv\.env,?\s*\}\s*,\s*\{\s*mailer\s*\},?\s*\)/s,
  );
  assert.doesNotMatch(contact, /site:\s*['"](nos|saoc)['"]/);
  assert.doesNotMatch(contact, /body\.site|value\.site|validation\.value\.site/);
  const sponsor = readFileSync(path.join(ROOT, 'app/api/sponsors/enquire/route.ts'), 'utf8');
  assert.match(sponsor, HOST_EXPR);
  assert.match(sponsor, /const site = siteForHost/);
  assert.match(sponsor, /handleSponsorEnquiry\(\s*\{[^;]*?,\s*site\s*\},/s);
  assert.doesNotMatch(sponsor, /\bsite\s*[:=]\s*['"](nos|saoc)['"]/);
});

for (const [file, exportName, override, expected] of ADMIN_NOTICE_SENDERS) {
  test(`${file} ${JSON.stringify(override)} sends to ${expected.join(' + ')} with an empty allowlist`, async () => {
    const { load } = makeLoader({ allowlist: undefined });
    const send = load(file)[exportName];
    assert.equal(typeof send, 'function', `${exportName} not exported from ${file}`);
    const calls = [];
    const input = override ? new Proxy({ ...override }, { get: (t, k) => (k in t ? t[k] : genericInput[k]) }) : genericInput;
    await send(input, { mailer: { send: async (args) => void calls.push(args) } });
    assert.deepEqual(calls.map((call) => call.to).sort(), [...expected].sort());
  });
}

test('reconciliation alert goes to Brad and the NOS Lee-Ann address', async () => {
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
  // Signature change (F5): alerts are grouped by the ORDER's environment; this row asserted the live
  // recipients, so its order is stamped live (issuedInTestMode false).
  await sendReconciliationAlert([
    { orderId: 'o1', buyerName: 'n', buyerEmail: 'b@example.com', amount: 1, m_payment_id: 'm', issuedInTestMode: false },
  ]);
  assert.equal(sent.length, 1, 'one send for all recipients');
  assert.deepEqual([...sent[0].to].sort(), [...NOS_TO].sort());
});

test('reconciliation alert for a beta or unstamped order goes to Brad only, one send per environment', async () => {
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
  const base = { buyerName: 'n', buyerEmail: 'b@example.com', amount: 1, m_payment_id: 'm' };
  await sendReconciliationAlert([
    { ...base, orderId: 'b1', issuedInTestMode: true },
    { ...base, orderId: 'b2' },
  ]);
  assert.equal(sent.length, 1);
  assert.deepEqual([...sent[0].to], ['brad@inunu.net']);
  sent.length = 0;
  await sendReconciliationAlert([
    { ...base, orderId: 'l1', issuedInTestMode: false },
    { ...base, orderId: 'b1', issuedInTestMode: true },
  ]);
  assert.equal(sent.length, 2, 'live and beta orders are never in one mail');
});

test('resolver: beta and local get Brad only, unknown gets nobody, whatever the list and extras', () => {
  const { load } = makeLoader({ allowlist: 'extra@example.com, 2027national@gmail.com' });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  for (const site of ['nos', 'saoc', 'both', 'spoofed']) {
    for (const env of ['beta', 'local']) {
      assert.deepEqual([...resolveAdminNoticeRecipients(site, ['info@saoc.co.za'], { env })], ['brad@inunu.net'], `${site}/${env}`);
    }
    assert.deepEqual([...resolveAdminNoticeRecipients(site, ['info@saoc.co.za'], { env: 'unknown' })], [], site);
  }
});

test('resolver: a call with no environment never defaults to live', () => {
  const { load } = makeLoader({ allowlist: undefined });
  const { resolveAdminNoticeRecipients } = load('lib/admin-recipients.ts');
  for (const options of [undefined, {}, { env: undefined }, { env: 'LIVE' }, { env: 'production' }]) {
    let result;
    try {
      result = [...resolveAdminNoticeRecipients('nos', [], options)];
    } catch {
      continue; // throwing is a refusal
    }
    assert.ok(!result.includes('2027national@gmail.com'), JSON.stringify(options));
  }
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
        getFirestore: () => ({
          collection: () => ({ doc: () => ref }),
          // Runs the transaction body against the same fake ref: reads via ref.get, writes via ref.update.
          // Writes are buffered and applied after the body, like a real transaction's commit.
          runTransaction: async (work) => {
            const writes = [];
            const result = await work({ get: (r) => r.get(), update: (r, patch) => writes.push(() => r.update(patch)) });
            for (const write of writes) await write();
            return result;
          },
        }),
      },
      '@/lib/secrets': { getSecret: () => 'secret' },
      // The cross-site guard has its own test (lib/admin-request-guard.test.ts).
      '@/lib/admin-request-guard': { refuseCrossSiteAdminRequest: () => null },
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
  assert.deepEqual([...resolveAdminNoticeRecipients('saoc', [], LIVE)], [...SAOC_TO, 'ok@example.com']);
});

test('one failing extra address does not fail the notice, a failing required one does', async () => {
  const { load } = makeLoader({ allowlist: 'extra@example.com' });
  const { sendToAllRecipients } = load('lib/admin-recipients.ts');
  const recipients = [...SAOC_TO, 'extra@example.com'];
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
