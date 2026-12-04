/**
 * Split F5, newsletter subscriber ids. Drives the REAL newsletter routes against the in-memory
 * Firestore of split-harness.ts. The rule under test: a beta write never touches a live record,
 * and a live write is never blocked by a beta record.
 * Run: pnpm exec tsx --test lib/live-beta-split/newsletter-env-ids.test.ts
 */
import './split-harness';

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { NextRequest } from 'next/server';

import { generateUnsubscribeToken, legacyBetaSubscriberId, newsletterDocId, newsletterDocIdFor } from '../newsletter';
import { resetWorld, store } from './split-harness';

type Side = 'beta' | 'live';
const HOSTS: Record<Side, string> = { beta: 'beta.saoc.co.za', live: 'saoc.co.za' };
const COLLECTION = 'newsletterSubscribers';
const EMAIL = 'grower@example.test';
const LIVE_ID = newsletterDocId(EMAIL);
const BETA_ID = `beta-${LIVE_ID}`;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const FLOOR_MS = 5000;
const LINK_TOKEN = generateUnsubscribeToken();

// Each request comes from its own address, so the per-address limiter never answers 429.
let requestCount = 0;
let currentHost = HOSTS.live;

// The unsubscribe-email route reads the site through next/headers, which only exists inside a
// real request. This stands in for it with the host of the request under test.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- must run after the harness hook
const nextHeadersPath = require.resolve('next/headers');
require.cache[nextHeadersPath] = {
  id: nextHeadersPath,
  filename: nextHeadersPath,
  loaded: true,
  exports: { headers: async () => new Headers({ host: currentHost }) },
} as unknown as NodeJS.Module; // a minimal module record; only `exports` is read

function post(side: Side, url: string, body: unknown): NextRequest {
  const host = HOSTS[side];
  currentHost = host;
  requestCount += 1;
  return new NextRequest(`https://${host}${url}`, {
    method: 'POST',
    headers: {
      host,
      'content-type': 'application/json',
      origin: `https://${host}`,
      'x-forwarded-for': `10.1.${Math.floor(requestCount / 250)}.${requestCount % 250}`,
    },
    body: JSON.stringify(body),
  });
}

type RouteModule = { POST: (req: NextRequest) => Promise<Response> };
function load(relative: string): RouteModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- must load after the harness hook
  return require(`../../${relative}`) as RouteModule;
}

function subscriber(deployEnv: string | undefined, token: string, topics = ['saoc']): Record<string, unknown> {
  return {
    email: EMAIL,
    status: 'subscribed',
    source: 'saoc-footer',
    topics,
    topicRemovals: [],
    restoreTopics: [],
    subscribedAt: new Date('2026-11-01T08:00:00Z'),
    unsubscribedAt: null,
    unsubscribedVia: null,
    unsubscribedBy: null,
    unsubscribeToken: token,
    ...(deployEnv === undefined ? {} : { deployEnv }),
  };
}

function at(id: string): Record<string, unknown> | undefined {
  return store.get(`${COLLECTION}/${id}`);
}

async function subscribe(side: Side): Promise<number> {
  const route = load('app/api/newsletter/subscribe/route');
  const response = await route.POST(
    post(side, '/api/newsletter/subscribe', { email: EMAIL, source: 'saoc-footer', topics: ['saoc'] }),
  );
  return response.status;
}

async function unsubscribeByEmail(side: Side): Promise<number> {
  const route = load('app/api/newsletter/unsubscribe-email/route');
  const response = await route.POST(post(side, '/api/newsletter/unsubscribe-email', { email: EMAIL }));
  return response.status;
}

async function unsubscribeByToken(side: Side, token: string): Promise<number> {
  const route = load('app/api/newsletter/unsubscribe/route');
  const response = await route.POST(post(side, '/api/newsletter/unsubscribe', { token }));
  return response.status;
}

async function adminUnsubscribe(side: Side, id: string): Promise<number> {
  const route = load('app/api/admin/newsletter/unsubscribe/route');
  const response = await route.POST(post(side, '/api/admin/newsletter/unsubscribe', { id, topics: ['saoc'] }));
  return response.status;
}

describe('newsletter ids', { timeout: FLOOR_MS * 20 }, () => {
  beforeEach(() => resetWorld());

  it('NI1 the id helper: live is the bare hash, beta is prefixed, anything else throws', () => {
    assert.equal(newsletterDocIdFor(EMAIL, 'live'), LIVE_ID);
    assert.equal(newsletterDocIdFor(EMAIL, 'beta'), BETA_ID);
    assert.throws(() => newsletterDocIdFor(EMAIL, 'unknown' as 'live'), /live or beta/);
    assert.equal(legacyBetaSubscriberId(BETA_ID), LIVE_ID);
    assert.equal(legacyBetaSubscriberId(LIVE_ID), null);
  });

  it('NI2 a beta sign-up writes the prefixed id and never the live id', async () => {
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.equal(at(BETA_ID)?.deployEnv, 'beta');
    assert.equal(at(LIVE_ID), undefined);
  });

  it('NI3 a beta sign-up leaves an existing live subscriber untouched', async () => {
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('live', 'live-token'));
    const before = store.snapshot();
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.equal(JSON.stringify(at(LIVE_ID)), JSON.stringify(store.get(`${COLLECTION}/${LIVE_ID}`)));
    assert.equal(store.snapshot()[`${COLLECTION}/${LIVE_ID}`], before[`${COLLECTION}/${LIVE_ID}`]);
    assert.equal(at(BETA_ID)?.deployEnv, 'beta');
  });

  it('NI4 a live sign-up is recorded when a beta record already holds the address', async () => {
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.equal(await subscribe('live'), HTTP_OK);
    assert.equal(at(LIVE_ID)?.deployEnv, 'live');
    assert.equal(at(LIVE_ID)?.status, 'subscribed');
    assert.equal(at(BETA_ID)?.deployEnv, 'beta');
  });

  it('NI5 a live sign-up replaces a beta record an older build left at the live id', async () => {
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('beta', 'old-beta-token'));
    assert.equal(await subscribe('live'), HTTP_OK);
    const record = at(LIVE_ID);
    assert.equal(record?.deployEnv, 'live');
    assert.notEqual(record?.unsubscribeToken, 'old-beta-token');
    assert.equal(at(BETA_ID), undefined);
  });

  it('NI6 a live sign-up leaves a record with an unknown stamp alone', async () => {
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('staging', 'other-token'));
    const before = store.snapshot();
    assert.equal(await subscribe('live'), HTTP_OK);
    assert.deepEqual(store.snapshot(), before);
  });

  it('NI7 a beta record an older build stored at the bare id is updated in place', async () => {
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('beta', 'old-beta-token', ['nos']));
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.equal(at(BETA_ID), undefined, 'no second beta record is created');
    assert.deepEqual(at(LIVE_ID)?.topics, ['saoc', 'nos']);
    assert.equal(at(LIVE_ID)?.deployEnv, 'beta');
  });

  it('NI8 unsubscribe by email changes only the request environment', async () => {
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('live', 'live-token'));
    store.seed(`${COLLECTION}/${BETA_ID}`, subscriber('beta', 'beta-token'));
    assert.equal(await unsubscribeByEmail('beta'), HTTP_OK);
    assert.equal(at(BETA_ID)?.status, 'unsubscribed');
    assert.equal(at(LIVE_ID)?.status, 'subscribed');
    assert.equal(await unsubscribeByEmail('live'), HTTP_OK);
    assert.equal(at(LIVE_ID)?.status, 'unsubscribed');
  });

  it('NI9 live unsubscribe by email does not touch a beta record at the live id; beta does', async () => {
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('beta', 'old-beta-token'));
    assert.equal(await unsubscribeByEmail('live'), HTTP_OK);
    assert.equal(at(LIVE_ID)?.status, 'subscribed');
    assert.equal(await unsubscribeByEmail('beta'), HTTP_OK);
    assert.equal(at(LIVE_ID)?.status, 'unsubscribed');
  });

  it('NI10 an unsubscribe link works only on the host of its own environment', async () => {
    store.seed(`${COLLECTION}/${BETA_ID}`, subscriber('beta', LINK_TOKEN));
    await unsubscribeByToken('live', LINK_TOKEN);
    assert.equal(at(BETA_ID)?.status, 'subscribed');
    await unsubscribeByToken('beta', LINK_TOKEN);
    assert.equal(at(BETA_ID)?.status, 'unsubscribed');
  });

  it('NI11 the admin by-id route resolves the request environment and accepts the prefixed id', async () => {
    store.seed(`${COLLECTION}/${BETA_ID}`, subscriber('beta', 'beta-token'));
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('live', 'live-token'));
    assert.equal(await adminUnsubscribe('live', BETA_ID), HTTP_NOT_FOUND);
    assert.equal(await adminUnsubscribe('beta', LIVE_ID), HTTP_NOT_FOUND);
    assert.equal(at(BETA_ID)?.status, 'subscribed');
    assert.equal(at(LIVE_ID)?.status, 'subscribed');
    assert.equal(await adminUnsubscribe('beta', BETA_ID), HTTP_OK);
    assert.equal(at(BETA_ID)?.status, 'unsubscribed');
    assert.equal(await adminUnsubscribe('live', LIVE_ID), HTTP_OK);
    assert.equal(at(LIVE_ID)?.status, 'unsubscribed');
  });

  it('NI12 a legacy beta record at the bare id stays visible to a beta admin', async () => {
    store.seed(`${COLLECTION}/${LIVE_ID}`, subscriber('beta', 'old-beta-token'));
    assert.equal(await adminUnsubscribe('live', LIVE_ID), HTTP_NOT_FOUND);
    assert.equal(await adminUnsubscribe('beta', LIVE_ID), HTTP_OK);
    assert.equal(at(LIVE_ID)?.status, 'unsubscribed');
  });
});
