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

function request(side: Side, method: 'POST' | 'GET', url: string, body?: unknown): NextRequest {
  const host = HOSTS[side];
  return new NextRequest(`https://${host}${url}`, {
    method,
    headers: { host, 'content-type': 'application/json' },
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
  { label: 'unstamped (legacy = live) record from the beta host', stamp: {}, side: 'beta' },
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

  function unsub(side: Side): Promise<Response> {
    return load('app/api/admin/newsletter/unsubscribe/route').POST(
      request(side, 'POST', '/api/admin/newsletter/unsubscribe', { id: HASH, topics: ['saoc'] }),
      ctx(HASH),
    );
  }

  for (const cross of CROSS) {
    it(`404 and no write for a ${cross.label}`, async () => {
      store.seed(`newsletterSubscribers/${HASH}`, { ...SUBSCRIBER, ...cross.stamp });
      const before = store.snapshot();
      const res = await unsub(cross.side);
      assert.equal(res.status, 404);
      assert.deepEqual(store.snapshot(), before);
      assert.deepEqual(store.writes, []);
    });
  }

  it('positive control: the same environment unsubscribes the topic', async () => {
    for (const env of ['beta', 'live'] as const) {
      resetWorld();
      store.seed(`newsletterSubscribers/${HASH}`, { ...SUBSCRIBER, deployEnv: env });
      const res = await unsub(env);
      assert.equal(res.status, 200, `${env} subscriber from its own host`);
      assert.ok(store.writes.length > 0, 'the removal was not written');
    }
  });
});
