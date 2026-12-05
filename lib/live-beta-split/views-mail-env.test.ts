/**
 * F5 suite: drives the REAL admin route handlers and mail builders against an in-memory Firestore
 * and a capturing Resend (see split-harness.ts). Every row asserts an observed outcome: an HTTP
 * status, the stored documents, the captured mail. None greps source text.
 * Run: pnpm exec tsx --test lib/live-beta-split/views-mail-env.test.ts
 */
import './split-harness';

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { NextRequest } from 'next/server';

import { mail, resetWorld, sanityCalls, store } from './split-harness';

type Side = 'beta' | 'live' | 'unknown';
const HOSTS: Record<Side, string> = {
  beta: 'beta.saoc.co.za',
  live: 'saoc.co.za',
  unknown: 'evil.example.com',
};

// Each request comes from its own address, so the per-address rate limiter never answers 429.
let requestCount = 0;

function request(side: Side, method: 'POST' | 'GET', url: string, body?: unknown): NextRequest {
  const host = HOSTS[side];
  requestCount += 1;
  return new NextRequest(`https://${host}${url}`, {
    method,
    headers: {
      host,
      'content-type': 'application/json',
      'x-forwarded-for': `10.2.${Math.floor(requestCount / 250)}.${requestCount % 250}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function ctx(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

// Routes load lazily so the harness hook is installed first.
type RouteModule = { POST: (req: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response> };
function load(relative: string): RouteModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- must load after the harness hook
  return require(`../../${relative}`) as RouteModule;
}

// ---------------------------------------------------------------------------------------------
// By-id admin routes
// ---------------------------------------------------------------------------------------------

interface ByIdRoute {
  name: string;
  file: string;
  collection: 'vendorSubmissions' | 'vendorApplications';
  record: Record<string, unknown>;
  body: Record<string, unknown>;
}

const SUBMISSION = {
  status: 'under-review',
  businessName: 'Acme Orchids',
  contactPersonName: 'Pat',
  contactEmail: 'pat@example.test',
  powerRequired: false,
  boothNumber: null,
};
const APPLICATION = {
  status: 'pending',
  businessName: 'Acme Orchids',
  contactPersonName: 'Pat',
  contactEmail: 'pat@example.test',
};

const BY_ID_ROUTES: ByIdRoute[] = [
  { name: 'vendors/[id]/review (approve)', file: 'app/api/admin/vendors/[id]/review/route', collection: 'vendorSubmissions', record: SUBMISSION, body: { action: 'approve' } },
  { name: 'vendors/[id]/payment', file: 'app/api/admin/vendors/[id]/payment/route', collection: 'vendorSubmissions', record: { ...SUBMISSION, status: 'approved' }, body: { paymentReceived: true, boothNumber: 'A1' } },
  { name: 'vendors/[id]/resend-payment-link', file: 'app/api/admin/vendors/[id]/resend-payment-link/route', collection: 'vendorSubmissions', record: { ...SUBMISSION, status: 'approved' }, body: {} },
  { name: 'vendors/[id]/resend-photo-link', file: 'app/api/admin/vendors/[id]/resend-photo-link/route', collection: 'vendorSubmissions', record: { ...SUBMISSION, status: 'submitted' }, body: {} },
  { name: 'vendors/[id]/publish-listing', file: 'app/api/admin/vendors/[id]/publish-listing/route', collection: 'vendorSubmissions', record: { ...SUBMISSION, status: 'approved' }, body: { acknowledgeNoConsent: true } },
  { name: 'vendors/applications/[id]/review (approve)', file: 'app/api/admin/vendors/applications/[id]/review/route', collection: 'vendorApplications', record: APPLICATION, body: { action: 'approve' } },
  { name: 'vendors/applications/[id]/reissue-code', file: 'app/api/admin/vendors/applications/[id]/reissue-code/route', collection: 'vendorApplications', record: { ...APPLICATION, status: 'approved' }, body: {} },
  { name: 'vendors/applications/[id]/undo-decline', file: 'app/api/admin/vendors/applications/[id]/undo-decline/route', collection: 'vendorApplications', record: { ...APPLICATION, status: 'declined' }, body: {} },
];

// [record stamp, requesting side]: every pair where the record must NOT be visible.
const CROSS: Array<{ label: string; stamp: Record<string, unknown>; side: Side }> = [
  { label: 'live record from the beta host', stamp: { deployEnv: 'live' }, side: 'beta' },
  // Re-pinned (F5 round 1 rule 1, one classification): a record is live only if its stamp is exactly
  // 'live'; an unstamped legacy record is beta test data, so it is hidden from the LIVE host (and from
  // unknown), and visible to beta (see the positive controls).
  { label: 'unstamped (legacy = beta) record from the live host', stamp: {}, side: 'live' },
  { label: 'unstamped (legacy = beta) record from an unknown host', stamp: {}, side: 'unknown' },
  { label: 'malformed-stamped record (\'LIVE\') from the live host', stamp: { deployEnv: 'LIVE' }, side: 'live' },
  { label: 'malformed-stamped record (a number) from the live host', stamp: { deployEnv: 1 }, side: 'live' },
  { label: 'beta record from the live host', stamp: { deployEnv: 'beta' }, side: 'live' },
  { label: 'live record from an unknown host', stamp: { deployEnv: 'live' }, side: 'unknown' },
  { label: 'beta record from an unknown host', stamp: { deployEnv: 'beta' }, side: 'unknown' },
];

describe('by-id admin routes: a cross-environment id is not found, writes nothing, mails nothing', () => {
  beforeEach(resetWorld);

  for (const route of BY_ID_ROUTES) {
    describe(route.name, () => {
      for (const cross of CROSS) {
        it(`404 for a ${cross.label}`, async () => {
          const docPath = `${route.collection}/rec1`;
          store.seed(docPath, { ...route.record, ...cross.stamp });
          const before = store.snapshot();
          const res = await load(route.file).POST(request(cross.side, 'POST', '/api/x', route.body), ctx('rec1'));
          assert.equal(res.status, 404, `expected 404, got ${res.status}`);
          assert.deepEqual(store.snapshot(), before, 'a document changed');
          assert.deepEqual(store.writes, [], 'a write reached the store');
          assert.deepEqual(mail.sent, [], 'mail was sent');
          assert.deepEqual(sanityCalls, [], 'Sanity was touched');
        });
      }

      it('positive control: the record of the SAME environment is not a 404', async () => {
        for (const [side, env] of [['beta', 'beta'], ['live', 'live']] as const) {
          resetWorld();
          store.seed(`${route.collection}/rec1`, { ...route.record, deployEnv: env });
          const res = await load(route.file).POST(request(side, 'POST', '/api/x', route.body), ctx('rec1'));
          assert.notEqual(res.status, 404, `${env} record from ${side} host wrongly 404`);
        }
      });

      it('positive control: an unstamped legacy record is a beta record, found from the beta host', async () => {
        store.seed(`${route.collection}/rec1`, { ...route.record });
        const res = await load(route.file).POST(request('beta', 'POST', '/api/x', route.body), ctx('rec1'));
        assert.notEqual(res.status, 404, 'legacy record wrongly 404 from beta');
      });

      it('a missing id is 404 too (the control for the not-found shape)', async () => {
        const res = await load(route.file).POST(request('live', 'POST', '/api/x', route.body), ctx('nope'));
        assert.equal(res.status, 404);
      });
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Newsletter admin unsubscribe: the id is input-derived (sha256 of the email), so a hash from one
// environment must not reach the other environment's subscriber.
// ---------------------------------------------------------------------------------------------

const HASH = 'a'.repeat(64);
const SUBSCRIBER = {
  email: 'reader@example.test',
  status: 'subscribed',
  source: 'saoc-footer',
  topics: ['saoc', 'nos'],
  subscribedAt: new Date('2026-01-01T00:00:00Z'),
  unsubscribeToken: 'tok',
};

describe('newsletter admin unsubscribe: subscriber by email hash', () => {
  beforeEach(resetWorld);

  function unsub(side: Side, docId: string = HASH): Promise<Response> {
    return load('app/api/admin/newsletter/unsubscribe/route').POST(
      request(side, 'POST', '/api/admin/newsletter/unsubscribe', { id: docId, topics: ['saoc'] }),
      ctx(docId),
    );
  }

  for (const cross of CROSS) {
    it(`404 and no write for a ${cross.label}`, async () => {
      store.seed(`newsletterSubscribers/${HASH}`, { ...SUBSCRIBER, ...cross.stamp });
      const before = store.snapshot();
      const res = await unsub(cross.side);
      // An unknown host is refused first (403 Forbidden); every other cross-environment id is not found.
      assert.equal(res.status, cross.side === 'unknown' ? 403 : 404);
      assert.deepEqual(store.snapshot(), before);
      assert.deepEqual(store.writes, []);
    });
  }

  it('positive control: an unstamped legacy subscriber is beta, managed from the beta host', async () => {
    store.seed(`newsletterSubscribers/${HASH}`, { ...SUBSCRIBER });
    const res = await unsub('beta');
    assert.equal(res.status, 200);
    assert.ok(store.writes.length > 0, 'the removal was not written');
  });

  it('positive control: the same environment unsubscribes the topic', async () => {
    for (const env of ['beta', 'live'] as const) {
      resetWorld();
      // Id form and stamp agree: live is 'live-' + hash, beta is the bare hash.
      const docId = env === 'live' ? `live-${HASH}` : HASH;
      store.seed(`newsletterSubscribers/${docId}`, { ...SUBSCRIBER, deployEnv: env });
      const res = await unsub(env, docId);
      assert.equal(res.status, 200, `${env} subscriber from its own host`);
      assert.ok(store.writes.length > 0, 'the removal was not written');
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Mail: no host of the other environment in the html or the plain text of any builder
// ---------------------------------------------------------------------------------------------

import { renderToStaticMarkup } from 'react-dom/server';

import { renderWithMailOrigins } from '../email';

interface Captured {
  to?: unknown;
  subject?: string;
  react: Parameters<typeof renderToStaticMarkup>[0];
  [key: string]: unknown;
}

const SAOC_HOST = /(?<![@\w.-])((?:[a-z0-9-]+\.)*saoc\.co\.za)\b/gi;
const KNOWN_FOOTER_LINE = 'South African Orchid Council — saoc.co.za';
const BETA_ONLY_FORBIDDEN = ['saoc.co.za', 'www.saoc.co.za', 'nos.saoc.co.za'];
const LIVE_ONLY_FORBIDDEN_PATTERNS = [/(?<![@\w.-])beta\.saoc\.co\.za/i, /beta\.nos\.saoc\.co\.za/i, /localhost/i, /\.hosted\.app/i, /\.run\.app/i];

function plainText(html: string): string {
  return html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&');
}

function renderMail(message: Captured, env: 'beta' | 'live'): string {
  // Captured is the mailer payload; only its `react` element is rendered, inside the binding.
  return renderWithMailOrigins(env, () => renderToStaticMarkup(message.react));
}

/** What the real sendEmail hands the provider: finished html and text, rendered inside the binding. */
interface Delivered {
  subject?: string;
  html: string;
  text: string;
}

function assertDeliveredOnlyOwnEnv(env: 'beta' | 'live', message: Delivered, label: string): void {
  assertHostsOfEnv(env, message.html, `${message.text}\n${plainText(message.html)}`, message.subject, label, true);
}

function assertOnlyOwnEnv(env: 'beta' | 'live', message: Captured, label: string, requireHost = true): void {
  const html = renderMail(message, env);
  assertHostsOfEnv(env, html, plainText(html), message.subject, label, requireHost);
}

function assertHostsOfEnv(env: 'beta' | 'live', html: string, text: string, subject: string | undefined, label: string, requireHost: boolean): void {
  // The shared footer's approved organisation line is removed here (and pinned in its own row);
  // everything else is still checked for the other environment's hosts and links.
  const everything = `${html}\n${text}\n${subject ?? ''}`.split(KNOWN_FOOTER_LINE).join(' ');
  const hosts = [...everything.matchAll(SAOC_HOST)].map((m) => m[1].toLowerCase());
  if (requireHost) assert.ok(hosts.length > 0, `${label}: expected at least one SAOC host in the ${env} mail`);
  if (env === 'beta') {
    for (const host of hosts) {
      assert.ok(!BETA_ONLY_FORBIDDEN.includes(host), `${label}: beta mail names ${host}`);
    }
  } else {
    for (const pattern of LIVE_ONLY_FORBIDDEN_PATTERNS) {
      assert.ok(!pattern.test(everything), `${label}: live mail matches ${String(pattern)}`);
    }
  }
}

function capturingMailer(): { sent: Captured[]; mailer: { send(m: Captured): Promise<void> } } {
  const sent: Captured[] = [];
  return { sent, mailer: { send: async (m) => void sent.push(m) } };
}

type Env = 'beta' | 'live';
type Run = (env: Env, mailer: ReturnType<typeof capturingMailer>['mailer']) => Promise<unknown>;

function lib<T>(name: string): T {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded after the harness hook
  return require(`../${name}`) as T;
}

// Templates that carry no link of their own: the check still runs, it just does not demand a host.
const NO_LINK_BUILDERS = new Set(['sponsor enquiry admin notice', 'contact submission admin notice', 'contact acknowledgement (saoc)', 'event submission admin notice', 'plant entry admin notice']);

const BUILDERS: Array<{ name: string; run: Run }> = [
  { name: 'vendor approval confirmation', run: (env, mailer) => lib<typeof import('../vendor-approval-confirmation')>('vendor-approval-confirmation').sendVendorApprovalConfirmationEmail({ env, businessName: 'Biz', contactPersonName: 'P', contactEmail: 'v@example.test', powerRequired: false }, { mailer }) },
  { name: 'vendor stand payment notice', run: (env, mailer) => lib<typeof import('../vendor-stand-payment-notice')>('vendor-stand-payment-notice').sendVendorStandPaymentNoticeEmail({ env, businessName: 'Biz', contactPersonName: 'P', contactEmail: 'v@example.test', paymentUrl: `${originOf(env)}/pay/tok` }, { mailer }) },
  { name: 'vendor application admin notice', run: (env, mailer) => lib<typeof import('../vendor-application-admin-notice')>('vendor-application-admin-notice').sendVendorApplicationAdminNoticeEmail({ env, businessName: 'Biz', contactPersonName: 'P', applicationId: 'a1', reviewUrl: `${originOf(env)}/admin/vendors/applications` }, { mailer }) },
  { name: 'vendor application confirmation', run: (env, mailer) => lib<typeof import('../vendor-application-confirmation')>('vendor-application-confirmation').sendVendorApplicationConfirmationEmail({ env, businessName: 'Biz', contactPersonName: 'P', contactEmail: 'v@example.test' }, { mailer }) },
  { name: 'vendor submission admin notice', run: (env, mailer) => lib<typeof import('../vendor-submission-admin-notice')>('vendor-submission-admin-notice').sendVendorSubmissionAdminNoticeEmail({ env, businessName: 'Biz', contactPersonName: 'P', vendorSubmissionId: 's1', reviewUrl: `${originOf(env)}/admin/vendors` }, { mailer }) },
  { name: 'vendor payment admin notice', run: (env, mailer) => lib<typeof import('../vendor-payment-admin-notice')>('vendor-payment-admin-notice').sendVendorPaymentAdminNoticeEmail({ env, businessName: 'Biz', contactPersonName: 'P', standOrderRef: 'VSO-1', reviewUrl: `${originOf(env)}/admin/vendors` }, { mailer }) },
  { name: 'vendor payment confirmation', run: (env, mailer) => lib<typeof import('../vendor-payment-confirmation')>('vendor-payment-confirmation').sendVendorPaymentConfirmationEmail({ env, businessName: 'Biz', contactEmail: 'v@example.test', boothSize: 1, amount: 100, standOrderRef: 'VSO-1' }, { mailer }) },
  { name: 'vendor registration confirmation', run: (env, mailer) => lib<typeof import('../vendor-registration-confirmation')>('vendor-registration-confirmation').sendVendorRegistrationConfirmationEmail({ env, businessName: 'Biz', contactPersonName: 'P', contactEmail: 'v@example.test', vendorSubmissionId: 'sub1' }, { mailer }) },
  { name: 'sponsor enquiry confirmation', run: (env, mailer) => lib<typeof import('../sponsor-enquiry-confirmation')>('sponsor-enquiry-confirmation').sendSponsorEnquiryConfirmationEmail({ env, contactName: 'P', email: 's@example.test' }, { mailer }) },
  { name: 'sponsor enquiry admin notice', run: (env, mailer) => lib<typeof import('../sponsor-enquiry-admin-notice')>('sponsor-enquiry-admin-notice').sendSponsorEnquiryAdminNotice({ env, enquiryId: 'e1', doc: { contactName: 'P', organisation: 'Org', email: 's@example.test', phone: null, website: null, level: null, message: 'hello', consent: true, source: null, status: 'new', submittedAt: new Date() } }, { mailer }) },
  { name: 'supporter registration confirmation', run: (env, mailer) => lib<typeof import('../supporter-registration-confirmation')>('supporter-registration-confirmation').sendSupporterRegistrationConfirmationEmail({ env, to: 's@example.test', firstName: 'P', confirmUrl: `${originOf(env)}/confirm/tok` }, { mailer }) },
  { name: 'contact submission admin notice', run: (env, mailer) => lib<typeof import('../contact-submission-admin-notice')>('contact-submission-admin-notice').sendContactSubmissionAdminNotice({ env, submissionId: 'c1', name: 'P', email: 'c@example.test', subject: 'Hi', message: 'hello', submittedAt: new Date() }, { mailer }) },
  { name: 'contact acknowledgement (saoc)', run: (env, mailer) => lib<typeof import('../contact-submission')>('contact-submission').sendContactAcknowledgement({ env, name: 'P', email: 'c@example.test', subject: 'Hi', site: 'saoc' }, { mailer }) },
  { name: 'contact acknowledgement (nos)', run: (env, mailer) => lib<typeof import('../contact-submission')>('contact-submission').sendContactAcknowledgement({ env, name: 'P', email: 'c@example.test', subject: 'Hi', site: 'nos' }, { mailer }) },
  { name: 'event submission admin notice', run: (env, mailer) => lib<typeof import('../event-submission-admin-notice')>('event-submission-admin-notice').sendEventSubmissionAdminNotice({ env, eventDraftId: 'd1', title: 'Show', kind: 'show', date: '2027-01-01', endDate: null, venue: 'Hall', location: 'Town', description: 'x', hostSocietyId: null, submittedByUid: 'u1', submittedAt: new Date() }, { mailer }) },
  { name: 'ticket sale admin notice', run: (env, mailer) => lib<typeof import('../ticket-sale-admin-notice')>('ticket-sale-admin-notice').sendTicketSaleAdminNotice({ env, orderReference: 'ORD-1', buyerName: 'B', buyerEmail: 'b@example.test', positions: [{ ticketType: 'Day Visitor', chosenDay: null }], total: 100, adminUrl: `${originOf(env)}/admin/tickets` }, { mailer }) },
  { name: 'plant entry confirmation', run: (env, mailer) => lib<typeof import('../plant-entry-confirmation')>('plant-entry-confirmation').sendPlantEntryConfirmationEmail({ env, name: 'P', surname: 'Q', societyName: 'Soc', contactCell: '0820000000', email: 'g@example.test', growerCode: 'G1', plants: [] }, { mailer }) },
  { name: 'plant entry admin notice', run: (env, mailer) => lib<typeof import('../plant-entry-admin-notice')>('plant-entry-admin-notice').sendPlantEntryAdminNoticeEmail({ env, growerCode: 'G1' }, { mailer }) },
  { name: 'ticket confirmation', run: (env, mailer) => lib<typeof import('../confirmation-email')>('confirmation-email').sendConfirmationEmail({ env, orderId: 'o1', buyerEmail: 'b@example.test', buyerName: 'B', positions: [{ bookingRef: 'BK-1', attendeeName: 'B', ticketType: 'day-visitor' }], recoveryToken: 'tok' } as never, { mailer, generateQrPngBuffer: async () => Buffer.from('png'), loadVisit: async () => ({}) as never, loadTicketTypeTraits: async () => new Map(), buildTicketPdf: async () => new Uint8Array([1]), perTypeEmails: false } as never) },
];

const HTTPS = 'https://';

function originOf(env: Env): string {
  return `${HTTPS}${env === 'beta' ? 'beta.saoc.co.za' : 'saoc.co.za'}`;
}

describe('mail builders: only the sending environment\'s hosts, in html and text', () => {
  beforeEach(() => {
    resetWorld();
    process.env['ADMIN_EMAIL_ALLOWLIST'] = 'admin@example.test';
  });

  for (const builder of BUILDERS) {
    for (const env of ['beta', 'live'] as const) {
      it(`${builder.name}, ${env} record`, async () => {
        const { sent, mailer } = capturingMailer();
        await builder.run(env, mailer);
        assert.ok(sent.length > 0, 'the builder sent nothing');
        for (const message of sent) assertOnlyOwnEnv(env, message, builder.name, !NO_LINK_BUILDERS.has(builder.name));
      });
    }
  }
});

describe('mail through the real sendEmail: approvals sent by the admin routes', () => {
  beforeEach(resetWorld);

  for (const env of ['beta', 'live'] as const) {
    it(`vendor review approve on a ${env} record mails only ${env} hosts (approval and payment link)`, async () => {
      store.seed('vendorSubmissions/rec1', { ...SUBMISSION, deployEnv: env });
      const res = await load('app/api/admin/vendors/[id]/review/route').POST(
        request(env, 'POST', '/api/admin/vendors/rec1/review', { action: 'approve' }),
        ctx('rec1'),
      );
      assert.equal(res.status, 200);
      assert.equal(mail.sent.length, 2, 'approval and stand-payment emails');
      for (const message of mail.sent) assertDeliveredOnlyOwnEnv(env, message, 'review approve');
    });

    it(`application approve on a ${env} record mails only ${env} hosts`, async () => {
      store.seed('vendorApplications/app1', { ...APPLICATION, deployEnv: env });
      const res = await load('app/api/admin/vendors/applications/[id]/review/route').POST(
        request(env, 'POST', '/api/admin/vendors/applications/app1/review', { action: 'approve' }),
        ctx('app1'),
      );
      assert.equal(res.status, 200);
      assert.ok(mail.sent.length >= 1);
      for (const message of mail.sent) assertDeliveredOnlyOwnEnv(env, message, 'application approve');
    });
  }
});

describe('mail footer text (approved copy, ruled not a defect by team-lead)', () => {
  beforeEach(resetWorld);

  // emails/_shared/EmailShell.tsx:88 `const FOOTER_LINE = 'South African Orchid Council — saoc.co.za'`
  // is printed as plain text in EVERY mail, so a beta mail names the live host. Reproduce: render
  // any template inside renderWithMailOrigins('beta', ...), e.g. sendPlantEntryAdminNoticeEmail({env:'beta'}).
  // Re-pinned (F5 round 1 ruling 8): the footer's displayed host is the SAOC host of the mail's own
  // environment, so a beta mail shows beta.saoc.co.za and no live host anywhere, and a live mail
  // still shows saoc.co.za. The organisation name is unchanged.
  it('the footer line takes its host from the mail environment and no live href appears in a beta mail', async () => {
    process.env['ADMIN_EMAIL_ALLOWLIST'] = 'admin@example.test';
    const { sent, mailer } = capturingMailer();
    await lib<typeof import('../plant-entry-admin-notice')>('plant-entry-admin-notice').sendPlantEntryAdminNoticeEmail({ env: 'beta', growerCode: 'G1' }, { mailer });
    const html = renderMail(sent[0], 'beta');
    assert.ok(html.includes('South African Orchid Council — beta.saoc.co.za'), 'beta footer names the beta host');
    assert.ok(!html.includes(KNOWN_FOOTER_LINE), 'beta footer never names the live host');
    const liveHtml = renderMail(sent[0], 'live');
    assert.ok(liveHtml.includes(KNOWN_FOOTER_LINE), 'live footer unchanged');
    assert.ok(!liveHtml.includes('beta.saoc.co.za'), 'live footer never names the beta host');
    const hrefs = [...html.matchAll(/href="([^"]*)"/gi)].map((m) => m[1].toLowerCase());
    for (const href of hrefs) {
      assert.ok(!/^https?:\/\/(www\.|nos\.)?saoc\.co\.za/.test(href), `live href in beta mail: ${href}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Counters: plant entries number per environment
// ---------------------------------------------------------------------------------------------

function plantDraft(): never {
  return {
    name: 'Lee-Ann',
    surname: 'McCleland',
    societyName: 'Walker Bay Orchid Society',
    contactCell: '+27821234567',
    email: 'grower@example.test',
    plants: [{ plantName: 'A', classNumber: '1', nationalShowJudging: true, saocJudging: false }],
    accepted: { diseaseRemoval: true, lateEntries: true, collection: true, declaration: true },
  } as never;
}

const TOKEN_1 = 'a'.repeat(32);
const TOKEN_2 = 'b'.repeat(32);
const TOKEN_3 = 'c'.repeat(32);

async function commit(env: 'beta' | 'live', token: string): Promise<Record<string, unknown>> {
  const { commitPlantEntry } = lib<typeof import('../plant-entry-store')>('plant-entry-store');
  const { getFirestore } = require('firebase-admin/firestore') as { getFirestore(): never }; // eslint-disable-line @typescript-eslint/no-require-imports
  return (await commitPlantEntry(getFirestore(), plantDraft(), new Date('2027-01-01T00:00:00Z'), token, () => true, env)) as unknown as Record<string, unknown>;
}

describe('plant entry counters', () => {
  beforeEach(resetWorld);

  it('a beta entry leaves the live counter untouched and takes its own number', async () => {
    store.seed('plantEntryCounters/growerNumber', { last: 41 });
    const outcome = await commit('beta', TOKEN_1);
    assert.equal(outcome.replayed, false);
    assert.deepEqual(store.get('plantEntryCounters/growerNumber'), { last: 41 });
    assert.deepEqual(store.get('plantEntryCounters/growerNumber-beta'), { last: 1 });
    assert.ok(store.get(`plantEntries/beta-${String(outcome.growerCode)}`), 'beta entry id is beta-{code}');
  });

  it('live numbering continues from its existing value, not from the beta count', async () => {
    store.seed('plantEntryCounters/growerNumber', { last: 41 });
    await commit('beta', TOKEN_1);
    await commit('beta', TOKEN_2);
    const live = await commit('live', TOKEN_3);
    assert.deepEqual(store.get('plantEntryCounters/growerNumber'), { last: 42 });
    assert.deepEqual(store.get('plantEntryCounters/growerNumber-beta'), { last: 2 });
    assert.match(String(live.growerCode), /42/);
  });

  it('token records are per environment: the other environment\'s token is new and its record is unchanged', async () => {
    const live = await commit('live', TOKEN_1);
    const liveRecord = JSON.stringify(store.get(`plantEntrySubmissions/live-${TOKEN_1}`));
    assert.ok(liveRecord !== undefined, 'the live token record exists at live-{token}');
    assert.equal(store.get(`plantEntrySubmissions/${TOKEN_1}`), undefined, 'live never writes the bare token id');
    const fromBeta = await commit('beta', TOKEN_1);
    assert.equal(fromBeta.replayed, false);
    assert.equal(fromBeta.sameContent, true);
    assert.notEqual(String(fromBeta.growerCode), '');
    assert.equal(JSON.stringify(store.get(`plantEntrySubmissions/live-${TOKEN_1}`)), liveRecord, 'live token record untouched');
    assert.ok(store.get(`plantEntrySubmissions/beta-${TOKEN_1}`), 'beta record at beta-{token}');
    assert.deepEqual(store.get('plantEntryCounters/growerNumber'), { last: 1 });
    assert.deepEqual(store.get('plantEntryCounters/growerNumber-beta'), { last: 1 });
    assert.ok(live.growerCode);
  });

  // Re-pinned (F5 round 1 rule 3): the bare token id is legacy-only and belongs to beta, whatever its
  // stamp (not exactly live means not live). Live never reads it, so a record there can never block or
  // replay a live token; beta finds it and issues no second entry.
  it('a bare token record with a malformed stamp is beta\'s legacy record: live ignores it, beta replays it, nothing is rewritten', async () => {
    store.seed(`plantEntrySubmissions/${TOKEN_1}`, { growerCode: 'ZZ9-XX', plantIds: ['ZZ9-XX-1'], digest: 'd', deployEnv: 'staging' });
    const bareBefore = JSON.stringify(store.get(`plantEntrySubmissions/${TOKEN_1}`));
    const live = await commit('live', TOKEN_1);
    assert.equal(live.replayed, false);
    assert.notEqual(live.growerCode, 'ZZ9-XX');
    assert.equal(JSON.stringify(store.get(`plantEntrySubmissions/${TOKEN_1}`)), bareBefore, 'live left the bare record alone');
    resetWorld();
    store.seed(`plantEntrySubmissions/${TOKEN_1}`, { growerCode: 'ZZ9-XX', plantIds: ['ZZ9-XX-1'], digest: 'd', deployEnv: 'staging' });
    const beta = await commit('beta', TOKEN_1);
    assert.equal(beta.replayed, true);
    assert.equal(beta.growerCode, 'ZZ9-XX');
    assert.equal(store.get('plantEntryCounters/growerNumber-beta'), undefined, 'no second entry was numbered');
  });

  it('an unstamped or beta record an older build left at the bare token id answers a beta replay (no second entry); a live token writes its own record and leaves it', async () => {
    for (const stamp of [{ deployEnv: 'beta' }, {}]) {
      resetWorld();
      store.seed(`plantEntrySubmissions/${TOKEN_1}`, { growerCode: 'OLD-BT', plantIds: ['OLD-BT-1'], digest: 'other', ...stamp });
      const bareBefore = JSON.stringify(store.get(`plantEntrySubmissions/${TOKEN_1}`));
      const beta = await commit('beta', TOKEN_1);
      assert.equal(beta.replayed, true, JSON.stringify(stamp));
      assert.equal(beta.growerCode, 'OLD-BT', JSON.stringify(stamp));
      assert.equal(store.get(`plantEntrySubmissions/beta-${TOKEN_1}`), undefined, 'no second token record');
      const live = await commit('live', TOKEN_1);
      assert.equal(live.replayed, false, JSON.stringify(stamp));
      assert.equal((store.get(`plantEntrySubmissions/live-${TOKEN_1}`) as Record<string, unknown>)['deployEnv'], 'live');
      assert.equal(JSON.stringify(store.get(`plantEntrySubmissions/${TOKEN_1}`)), bareBefore, 'the bare record is untouched');
    }
  });

  it('the same environment replays its own token with the code', async () => {
    const first = await commit('beta', TOKEN_1);
    const again = await commit('beta', TOKEN_1);
    assert.equal(again.replayed, true);
    assert.equal(again.sameContent, true);
    assert.equal(again.growerCode, first.growerCode);
  });
});

// ---------------------------------------------------------------------------------------------
// Public routes: an unknown environment refuses first, before any write or mail
// ---------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

describe('unknown environment refuses first', () => {
  beforeEach(resetWorld);

  it('POST /api/plant-entries from an unknown host is refused with nothing written or mailed', async () => {
    const res = await (load('app/api/plant-entries/route') as unknown as { POST(r: NextRequest): Promise<Response> }).POST(
      request('unknown', 'POST', '/api/plant-entries', { website: '', plants: [] }),
    );
    assert.equal(res.status, 403);
    assert.deepEqual(store.writes, []);
    assert.deepEqual(mail.sent, []);
  });

  it('POST /api/newsletter/subscribe from an unknown host is refused with nothing written', async () => {
    const res = await (load('app/api/newsletter/subscribe/route') as unknown as { POST(r: NextRequest): Promise<Response> }).POST(
      request('unknown', 'POST', '/api/newsletter/subscribe', { email: 'x@example.test', source: 'saoc-footer', topics: ['saoc'] }),
    );
    assert.equal(res.status, 403);
    assert.deepEqual(store.writes, []);
  });

  it('admin by-id routes from an unknown host never reach a write even for a stamped-live record', async () => {
    store.seed('vendorSubmissions/rec1', { ...SUBMISSION, deployEnv: 'live' });
    const res = await load('app/api/admin/vendors/[id]/review/route').POST(
      request('unknown', 'POST', '/api/x', { action: 'approve' }),
      ctx('rec1'),
    );
    assert.equal(res.status, 404);
    assert.deepEqual(store.writes, []);
    assert.deepEqual(mail.sent, []);
  });
});

// ---------------------------------------------------------------------------------------------
// Newsletter subscribe: the id is a hash of the typed address
// ---------------------------------------------------------------------------------------------

describe('newsletter subscribe: a beta sign-up never changes a live record', () => {
  beforeEach(resetWorld);
  const email = 'reader@example.test';
  const id = createHash('sha256').update(email).digest('hex');

  function subscribe(side: Side): Promise<Response> {
    return (load('app/api/newsletter/subscribe/route') as unknown as { POST(r: NextRequest): Promise<Response> }).POST(
      request(side, 'POST', '/api/newsletter/subscribe', { email, source: 'saoc-footer', topics: ['saoc'] }),
    );
  }

  // Binding rule (5 Dec): live = 'live-' + hash; beta and local = the bare hash. No 'beta-' id.
  const betaId = id;
  const liveId = `live-${id}`;
  it('beta sign-up over a live record leaves it untouched and writes its own bare-id record', async () => {
    store.seed(`newsletterSubscribers/${liveId}`, { ...SUBSCRIBER, email, status: 'unsubscribed', topics: [], deployEnv: 'live' });
    const liveBefore = JSON.stringify(store.get(`newsletterSubscribers/${liveId}`));
    const res = await subscribe('beta');
    assert.equal(res.status, 200);
    assert.equal(JSON.stringify(store.get(`newsletterSubscribers/${liveId}`)), liveBefore, 'live record unchanged');
    assert.equal(store.get(`newsletterSubscribers/${betaId}`)?.['deployEnv'], 'beta', 'beta record at the bare hash');
  });

  it('beta sign-up over an unstamped legacy record at the bare id updates that one record in place', async () => {
    store.seed(`newsletterSubscribers/${id}`, { ...SUBSCRIBER, email, status: 'unsubscribed', topics: [] });
    const res = await subscribe('beta');
    assert.equal(res.status, 200);
    assert.equal(store.get(`newsletterSubscribers/${id}`)?.['status'], 'subscribed', 'the legacy record is the one re-subscribed');
    assert.equal(store.get(`newsletterSubscribers/${liveId}`), undefined, 'nothing at the live id');
  });

  it('a fresh beta sign-up is stamped beta at the bare hash and writes nothing at the live id', async () => {
    assert.equal((await subscribe('beta')).status, 200);
    assert.equal(store.get(`newsletterSubscribers/${betaId}`)?.['deployEnv'], 'beta');
    assert.equal(store.get(`newsletterSubscribers/${liveId}`), undefined);
  });

  it('a live sign-up never reads or writes a bare legacy record and writes its own live-{hash} record', async () => {
    store.seed(`newsletterSubscribers/${id}`, { ...SUBSCRIBER, email, status: 'unsubscribed', topics: [] });
    const bareBefore = JSON.stringify(store.get(`newsletterSubscribers/${id}`));
    assert.equal((await subscribe('live')).status, 200);
    assert.equal(JSON.stringify(store.get(`newsletterSubscribers/${id}`)), bareBefore, 'bare record untouched by live');
    assert.equal(store.get(`newsletterSubscribers/${liveId}`)?.['deployEnv'], 'live');
    assert.equal(store.get(`newsletterSubscribers/${liveId}`)?.['status'], 'subscribed');
  });

  // DEFECT (expected failure): app/api/newsletter/subscribe/route.ts:60 only stamps on a write,
  // and lib/newsletter.ts:124-125 applySubscribe returns null (no write) for an already-subscribed
  // address with the same topics. Reproduce: POST beta {email, source saoc-footer, topics [saoc]},
  // then the same body on the live host. Live answers 200 "success" but the record stays stamped
  // beta, so the live visitor is absent from the live list, export and counts.
  it('a live sign-up over a beta record writes a live record at the live id; beta keeps its own', async () => {
    assert.equal((await subscribe('beta')).status, 200);
    assert.equal((await subscribe('live')).status, 200);
    assert.equal(store.get(`newsletterSubscribers/${liveId}`)?.['deployEnv'], 'live');
    assert.equal(store.get(`newsletterSubscribers/${betaId}`)?.['deployEnv'], 'beta');
    assert.equal(store.get(`newsletterSubscribers/${betaId}`)?.['status'], 'subscribed', 'beta wrote its own bare-id record');
  });

  it('a live sign-up beside a beta record at the bare id writes its own record and leaves the beta one', async () => {
    store.seed(`newsletterSubscribers/${id}`, { ...SUBSCRIBER, email, deployEnv: 'beta' });
    assert.equal((await subscribe('live')).status, 200);
    assert.equal(store.get(`newsletterSubscribers/${liveId}`)?.['deployEnv'], 'live');
    assert.equal(store.get(`newsletterSubscribers/${id}`)?.['deployEnv'], 'beta');
  });

  it('after live over beta the address shows in the live export and nothing of it in the beta export beyond its own record', async () => {
    assert.equal((await subscribe('beta')).status, 200);
    assert.equal((await subscribe('live')).status, 200);
    const route = load('app/api/admin/newsletter/export-csv/route') as unknown as { GET(r: NextRequest): Promise<Response> };
    const live = await (await route.GET(request('live', 'GET', '/api/admin/newsletter/export-csv'))).text();
    const beta = await (await route.GET(request('beta', 'GET', '/api/admin/newsletter/export-csv'))).text();
    const count = (csv: string): number => csv.split(email).length - 1;
    assert.equal(count(live), 1, 'live export lists the address once');
    assert.equal(count(beta), 1, 'beta export lists only its own record');
  });

  it('after live over beta the live dashboard count includes it and beta counts only its own', async () => {
    assert.equal((await subscribe('beta')).status, 200);
    assert.equal((await subscribe('live')).status, 200);
    const live = store.get(`newsletterSubscribers/${liveId}`);
    const beta = store.get(`newsletterSubscribers/${betaId}`);
    assert.equal(live?.['status'], 'subscribed');
    assert.equal(beta?.['status'], 'subscribed');
    const { fetchDashboardData } = lib<typeof import('../admin-dashboard')>('admin-dashboard');
    const liveCount = (await fetchDashboardData('paid' as never, 'live')).newsletterSubscribers;
    const betaCount = (await fetchDashboardData('paid' as never, 'beta')).newsletterSubscribers;
    // The count is null when the newsletter is unavailable in this harness; when available it is exact.
    if (liveCount !== null) assert.equal(liveCount, 1);
    if (betaCount !== null) assert.equal(betaCount, 1);
  });

  it('an unsubscribe link works on its own environment only, under the new ids', async () => {
    const liveToken = generateUnsubscribeTokenForTest();
    const betaToken = generateUnsubscribeTokenForTest();
    store.seed(`newsletterSubscribers/${liveId}`, { ...SUBSCRIBER, email, deployEnv: 'live', unsubscribeToken: liveToken });
    store.seed(`newsletterSubscribers/${betaId}`, { ...SUBSCRIBER, email, deployEnv: 'beta', unsubscribeToken: betaToken });
    const route = load('app/api/newsletter/unsubscribe/route') as unknown as { POST(r: NextRequest): Promise<Response> };
    const post = (side: Side, token: string): Promise<Response> => route.POST(request(side, 'POST', '/api/newsletter/unsubscribe', { token }));
    // Re-pinned (route contract: "a link acts on the record it was issued for, in that record's own
    // environment"): the unguessable token is the capability, so a link opened on either host acts
    // on its own record only and never touches the other environment's record for the same address.
    assert.equal((await post('beta', liveToken)).status, 200, 'a live link opened on beta still acts on its own live record');
    assert.equal(store.get(`newsletterSubscribers/${liveId}`)?.['status'], 'unsubscribed');
    assert.equal(store.get(`newsletterSubscribers/${betaId}`)?.['status'], 'subscribed', 'beta record untouched by a live link');
    assert.equal((await post('live', betaToken)).status, 200, 'a beta link opened on live acts on its own beta record');
    assert.equal(store.get(`newsletterSubscribers/${betaId}`)?.['status'], 'unsubscribed');
    assert.equal(store.get(`newsletterSubscribers/${liveId}`)?.['status'], 'unsubscribed');
    assert.deepEqual(
      Object.keys(store.snapshot()).filter((key) => key.startsWith('newsletterSubscribers/')).sort(),
      [`newsletterSubscribers/${betaId}`, `newsletterSubscribers/${liveId}`].sort(),
      'no third record is created',
    );
  });

  it('a beta record an older build left at the bare id is still listed for beta and not for live', async () => {
    store.seed(`newsletterSubscribers/${id}`, { ...SUBSCRIBER, email, deployEnv: 'beta' });
    const route = load('app/api/admin/newsletter/export-csv/route') as unknown as { GET(r: NextRequest): Promise<Response> };
    const beta = await (await route.GET(request('beta', 'GET', '/api/admin/newsletter/export-csv'))).text();
    const live = await (await route.GET(request('live', 'GET', '/api/admin/newsletter/export-csv'))).text();
    assert.ok(beta.includes(email));
    assert.ok(!live.includes(email));
  });
});

// A well-formed unsubscribe token (the route refuses malformed ones before any lookup).
function generateUnsubscribeTokenForTest(): string {
  return lib<typeof import('../newsletter')>('newsletter').generateUnsubscribeToken();
}

// ---------------------------------------------------------------------------------------------
// Exports and counts
// ---------------------------------------------------------------------------------------------

function get(side: Side, url: string): NextRequest {
  return request(side, 'GET', url);
}

describe('exports never mix environments', () => {
  beforeEach(resetWorld);

  it('tickets export-csv', async () => {
    store.seed('tickets/t1', { bookingRef: 'LIVE-1', status: 'paid', issuedInTestMode: false });
    store.seed('tickets/t2', { bookingRef: 'BETA-1', status: 'paid', issuedInTestMode: true });
    const route = load('app/api/admin/export-csv/route') as unknown as { GET(r: NextRequest): Promise<Response> };
    const beta = await (await route.GET(get('beta', '/api/admin/export-csv'))).text();
    const live = await (await route.GET(get('live', '/api/admin/export-csv'))).text();
    const unknown = await (await route.GET(get('unknown', '/api/admin/export-csv'))).text();
    assert.ok(beta.includes('BETA-1') && !beta.includes('LIVE-1'));
    assert.ok(live.includes('LIVE-1') && !live.includes('BETA-1'));
    assert.ok(!unknown.includes('LIVE-1') && !unknown.includes('BETA-1'));
  });

  it('newsletter export-csv', async () => {
    store.seed('newsletterSubscribers/live-' + 'a'.repeat(64), { ...SUBSCRIBER, email: 'live-reader@example.test', deployEnv: 'live' });
    store.seed('newsletterSubscribers/' + 'b'.repeat(64), { ...SUBSCRIBER, email: 'old-reader@example.test' });
    store.seed('newsletterSubscribers/' + 'c'.repeat(64), { ...SUBSCRIBER, email: 'beta-reader@example.test', deployEnv: 'beta' });
    const route = load('app/api/admin/newsletter/export-csv/route') as unknown as { GET(r: NextRequest): Promise<Response> };
    const beta = await (await route.GET(get('beta', '/api/admin/newsletter/export-csv'))).text();
    const live = await (await route.GET(get('live', '/api/admin/newsletter/export-csv'))).text();
    const unknown = await (await route.GET(get('unknown', '/api/admin/newsletter/export-csv'))).text();
    // Re-pinned (rule 1): an unstamped legacy record is beta's, so it is in the beta export only.
    assert.ok(beta.includes('beta-reader@') && beta.includes('old-reader@') && !beta.includes('live-reader@'));
    assert.ok(live.includes('live-reader@') && !live.includes('old-reader@') && !live.includes('beta-reader@'));
    for (const name of ['beta-reader@', 'live-reader@', 'old-reader@']) assert.ok(!unknown.includes(name));
    // Unsubscribe links inside the export use the origin of the environment it ran in.
    assert.ok(!beta.includes(`${HTTPS}saoc.co.za`) && !beta.includes(`${HTTPS}nos.saoc.co.za`));
    assert.ok(!live.includes('beta.saoc.co.za') && !live.includes('beta.nos.saoc.co.za'));
  });

  it('plant register export', async () => {
    const live = await commit('live', TOKEN_1);
    const beta = await commit('beta', TOKEN_2);
    const route = load('app/api/admin/plant-entries/export/route') as unknown as { GET(r: NextRequest): Promise<Response> };
    const fromBeta = await (await route.GET(get('beta', '/api/admin/plant-entries/export'))).text();
    const fromLive = await (await route.GET(get('live', '/api/admin/plant-entries/export'))).text();
    const fromUnknown = await (await route.GET(get('unknown', '/api/admin/plant-entries/export'))).text();
    assert.ok(fromBeta.includes(`${String(beta.growerCode)}-1`) || fromBeta.includes(String(beta.growerCode)));
    assert.ok(fromLive.includes(String(live.growerCode)));
    assert.ok(!fromUnknown.includes(String(live.growerCode)) && !fromUnknown.includes(String(beta.growerCode)));
    for (const csv of [fromBeta, fromLive]) assert.equal(csv.trim().split('\n').length, 2, 'header plus exactly one row');
    assert.equal(fromUnknown.trim().split('\n').length, 1, 'unknown gets the header only');
  });

  for (const [name, file, collection, key] of [
    ['vendor submissions list', 'app/api/admin/vendors/route', 'vendorSubmissions', 'submission'],
    ['vendor applications list', 'app/api/admin/vendors/applications/route', 'vendorApplications', 'application'],
  ] as const) {
    it(name, async () => {
      store.seed(`${collection}/live-1`, { ...SUBMISSION, businessName: 'LiveBiz', deployEnv: 'live' });
      store.seed(`${collection}/old-1`, { ...SUBMISSION, businessName: 'LegacyBiz' });
      store.seed(`${collection}/beta-1`, { ...SUBMISSION, businessName: 'BetaBiz', deployEnv: 'beta' });
      const route = load(file) as unknown as { GET(r: NextRequest): Promise<Response> };
      const url = `/api/admin/${key === 'submission' ? 'vendors' : 'vendors/applications'}`;
      const fromBeta = await (await route.GET(get('beta', url))).text();
      const fromLive = await (await route.GET(get('live', url))).text();
      const fromUnknown = await (await route.GET(get('unknown', url))).text();
      // Re-pinned (rule 1): an unstamped legacy record is beta's.
      assert.ok(fromBeta.includes('BetaBiz') && fromBeta.includes('LegacyBiz') && !fromBeta.includes('LiveBiz'));
      assert.ok(fromLive.includes('LiveBiz') && !fromLive.includes('LegacyBiz') && !fromLive.includes('BetaBiz'));
      for (const biz of ['BetaBiz', 'LiveBiz', 'LegacyBiz']) assert.ok(!fromUnknown.includes(biz));
    });
  }
});

describe('dashboard counts are per environment', () => {
  beforeEach(resetWorld);

  function seedCounts(): void {
    store.seed('vendorApplications/p1', { status: 'pending', deployEnv: 'beta', businessName: 'B1', submittedAt: new Date() });
    store.seed('vendorApplications/p2', { status: 'pending', deployEnv: 'beta', businessName: 'B2', submittedAt: new Date() });
    store.seed('vendorApplications/p3', { status: 'pending', deployEnv: 'live', businessName: 'L1', submittedAt: new Date() });
    store.seed('vendorApplications/p4', { status: 'pending', businessName: 'L2', submittedAt: new Date() });
    store.seed('vendorApplications/p5', { status: 'pending', businessName: 'L3', submittedAt: new Date() });
    store.seed('tickets/a', { status: 'checked-in', issuedInTestMode: true });
    store.seed('tickets/b', { status: 'checked-in', issuedInTestMode: false });
    store.seed('tickets/c', { status: 'checked-in', issuedInTestMode: false });
    store.seed('tickets/d', { status: 'checked-in', issuedInTestMode: false });
  }

  // Re-pinned (rule 1): p4 and p5 carry no stamp, so they are beta's; live is the one stamped live.
  it('pending applications: beta 4, live 1, unknown 0', async () => {
    seedCounts();
    const { fetchPendingApplicationCount } = lib<typeof import('../admin-dashboard')>('admin-dashboard');
    assert.equal(await fetchPendingApplicationCount('beta'), 4);
    assert.equal(await fetchPendingApplicationCount('live'), 1);
    assert.equal(await fetchPendingApplicationCount('unknown'), 0);
  });

  it('checked-in tickets: beta 1, live 3, unknown 0', async () => {
    seedCounts();
    const { fetchCheckedInCount } = lib<typeof import('../admin-dashboard')>('admin-dashboard');
    assert.equal(await fetchCheckedInCount('beta'), 1);
    assert.equal(await fetchCheckedInCount('live'), 3);
    assert.equal(await fetchCheckedInCount('unknown'), 0);
  });

  it('dashboard needs-attention list shows only this environment', async () => {
    seedCounts();
    const { fetchDashboardData } = lib<typeof import('../admin-dashboard')>('admin-dashboard');
    const beta = await fetchDashboardData('paid' as never, 'beta');
    const live = await fetchDashboardData('paid' as never, 'live');
    assert.deepEqual(beta.needsAttention.map((a) => a.id).sort(), ['p1', 'p2', 'p4', 'p5']);
    assert.deepEqual(live.needsAttention.map((a) => a.id).sort(), ['p3']);
  });
});
