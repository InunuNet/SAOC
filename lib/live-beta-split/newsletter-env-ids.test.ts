/**
 * Split F5, newsletter subscriber ids. Drives the REAL newsletter routes and store against the
 * in-memory Firestore of split-harness.ts, which records every document id read and every query.
 *
 * The rule under test (binding, team-lead 5 Dec): one newsletter document per address per
 * environment and one id form each. LIVE = 'live-' + hash. BETA and LOCAL = the bare hash (what
 * every existing beta record already has). There is no 'beta-' id. A document at an environment's
 * id whose stamp that environment may not see is BLOCKED: never treated as own, never overwritten.
 * Token operations stay environment-blind and write the token's own document.
 * Run: pnpm exec tsx --test lib/live-beta-split/newsletter-env-ids.test.ts
 */
import './split-harness';

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { NextRequest } from 'next/server';

import { generateUnsubscribeToken, newsletterDocId, newsletterDocIdFor, normaliseNewsletterEmail } from '../newsletter';
import { countSubscribedSubscribers, listAllSubscribers } from '../newsletter-store';
import { resetWorld, session, store } from './split-harness';

type Side = 'beta' | 'live';
type AnySide = Side | 'local' | 'unknown';
const HOSTS: Record<AnySide, string> = {
  beta: 'beta.saoc.co.za',
  live: 'saoc.co.za',
  local: 'localhost:3000',
  unknown: 'evil.example.com',
};
const SIDES: readonly Side[] = ['beta', 'live'];
const COLLECTION = 'newsletterSubscribers';
const EMAIL = 'grower@example.test';
const BARE_ID = newsletterDocId(EMAIL);
const LIVE_ID = `live-${BARE_ID}`;
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const FLOOR_MS = 5000;
const LIVE_TOKEN = generateUnsubscribeToken();
const BETA_TOKEN = generateUnsubscribeToken();

// Each request comes from its own address, so the per-address limiter never answers 429.
let requestCount = 0;
let currentHost = HOSTS.live;

// The unsubscribe-email route reads the site through next/headers, which only exists inside a
// real request. This stands in for it with the host of the request under test.
const nextHeadersPath = require.resolve('next/headers');
require.cache[nextHeadersPath] = {
  id: nextHeadersPath,
  filename: nextHeadersPath,
  loaded: true,
  exports: { headers: async () => new Headers({ host: currentHost }) },
} as unknown as NodeJS.Module; // a minimal module record; only `exports` is read

function post(side: AnySide, url: string, body: unknown): NextRequest {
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

function subscriber(
  deployEnv: string | undefined,
  token: string,
  topics: string[] = ['saoc'],
  email: string = EMAIL,
): Record<string, unknown> {
  return {
    email,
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

function seed(id: string, data: Record<string, unknown>): void {
  store.seed(`${COLLECTION}/${id}`, data);
}

function at(id: string): Record<string, unknown> | undefined {
  return store.get(`${COLLECTION}/${id}`);
}

function raw(id: string): string | undefined {
  return store.snapshot()[`${COLLECTION}/${id}`];
}

function ids(): string[] {
  return [...store.docs.keys()].filter((key) => key.startsWith(`${COLLECTION}/`)).map((key) => key.slice(COLLECTION.length + 1)).sort();
}

/** Document ids read from the subscriber collection by id since the last clearReads. */
function idsRead(): string[] {
  return store.reads.filter((path) => path.startsWith(`${COLLECTION}/`)).map((path) => path.slice(COLLECTION.length + 1));
}

function queriesRun(): Array<{ collection: string; wheres: string[] }> {
  return store.queries.filter((query) => query.collection === COLLECTION);
}

async function subscribe(side: AnySide, email: string = EMAIL, topics: string[] = ['saoc']): Promise<number> {
  const route = load('app/api/newsletter/subscribe/route');
  const response = await route.POST(post(side, '/api/newsletter/subscribe', { email, source: 'saoc-footer', topics }));
  return response.status;
}

async function unsubscribeByEmail(side: AnySide): Promise<number> {
  const route = load('app/api/newsletter/unsubscribe-email/route');
  const response = await route.POST(post(side, '/api/newsletter/unsubscribe-email', { email: EMAIL }));
  return response.status;
}

async function unsubscribeByToken(side: AnySide, token: string): Promise<number> {
  const route = load('app/api/newsletter/unsubscribe/route');
  const response = await route.POST(post(side, '/api/newsletter/unsubscribe', { token }));
  return response.status;
}

async function preferencesByToken(side: AnySide, token: string, topics: string[]): Promise<number> {
  const route = load('app/api/newsletter/preferences/route');
  const response = await route.POST(post(side, '/api/newsletter/preferences', { token, topics }));
  return response.status;
}

async function adminUnsubscribe(side: AnySide, id: string): Promise<number> {
  const route = load('app/api/admin/newsletter/unsubscribe/route');
  const response = await route.POST(post(side, '/api/admin/newsletter/unsubscribe', { id, topics: ['saoc'] }));
  return response.status;
}

const MISSING_ID = newsletterDocId('nobody@example.test');

async function adminBody(side: AnySide, id: string): Promise<unknown> {
  const route = load('app/api/admin/newsletter/unsubscribe/route');
  const response = await route.POST(post(side, '/api/admin/newsletter/unsubscribe', { id, topics: ['saoc'] }));
  return { status: response.status, body: await response.text() };
}

describe('newsletter ids', { timeout: FLOOR_MS * 20 }, () => {
  beforeEach(() => resetWorld());

  it('NI1 the id helper: live is live-prefixed, beta is the bare hash, nothing is beta-prefixed', () => {
    assert.equal(newsletterDocIdFor(EMAIL, 'live'), LIVE_ID);
    assert.equal(newsletterDocIdFor(EMAIL, 'beta'), BARE_ID);
    assert.match(BARE_ID, /^[0-9a-f]{64}$/);
    assert.throws(() => newsletterDocIdFor(EMAIL, 'unknown' as 'live'), /live or beta/);
  });

  it('NI2 a beta sign-up for a new address creates the BARE id with the beta stamp, and nothing else', async () => {
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.equal(at(BARE_ID)?.deployEnv, 'beta');
    assert.equal(at(BARE_ID)?.status, 'subscribed');
    assert.deepEqual(ids(), [BARE_ID], 'one document, at the bare id');
  });

  it('NI2b a local sign-up uses the same bare id and never a live-prefixed one', async () => {
    assert.equal(await subscribe('local'), HTTP_OK);
    assert.deepEqual(ids(), [BARE_ID]);
    assert.notEqual(at(BARE_ID)?.deployEnv, 'live');
  });

  it('NI3 a beta sign-up leaves an existing live subscriber untouched', async () => {
    seed(LIVE_ID, subscriber('live', LIVE_TOKEN));
    const before = raw(LIVE_ID);
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.equal(raw(LIVE_ID), before);
    assert.equal(at(BARE_ID)?.deployEnv, 'beta');
    assert.deepEqual(ids(), [BARE_ID, LIVE_ID].sort());
  });

  it('NI4 a live sign-up creates live-<hash> beside a beta record and leaves the bare record alone', async () => {
    assert.equal(await subscribe('beta'), HTTP_OK);
    const betaBefore = raw(BARE_ID);
    assert.equal(await subscribe('live'), HTTP_OK);
    assert.equal(at(LIVE_ID)?.deployEnv, 'live');
    assert.equal(at(LIVE_ID)?.status, 'subscribed');
    assert.equal(raw(BARE_ID), betaBefore);
    assert.deepEqual(ids(), [BARE_ID, LIVE_ID].sort());
  });

  it('NI5 a live sign-up reads its own id only, never the bare id, and leaves a legacy record untouched', async () => {
    seed(BARE_ID, subscriber(undefined, 'legacy-token'));
    const before = raw(BARE_ID);
    store.clearReads();
    assert.equal(await subscribe('live'), HTTP_OK);
    assert.ok(idsRead().includes(LIVE_ID), 'positive control: the recorder saw the live id read');
    assert.ok(!idsRead().includes(BARE_ID), `live read the bare id: ${idsRead().join(', ')}`);
    assert.equal(raw(BARE_ID), before);
    assert.equal(at(LIVE_ID)?.deployEnv, 'live');
    assert.notEqual(at(LIVE_ID)?.unsubscribeToken, 'legacy-token');
  });

  for (const [name, run] of [
    ['subscribe', () => subscribe('live')],
    ['unsubscribe by email form', () => unsubscribeByEmail('live')],
    ['admin unsubscribe', () => adminUnsubscribe('live', LIVE_ID)],
  ] as const) {
    it(`NI5b live ${name} never reads the bare id even with a beta record there`, async () => {
      seed(BARE_ID, subscriber('beta', BETA_TOKEN));
      seed(LIVE_ID, subscriber('live', LIVE_TOKEN));
      store.clearReads();
      await run();
      assert.ok(idsRead().includes(LIVE_ID), 'positive control: the recorder saw the live id read');
      assert.ok(!idsRead().includes(BARE_ID), `live ${name} read the bare id`);
    });
  }

  it('NI7 a beta sign-up updates an unstamped legacy record in place; no second record', async () => {
    seed(BARE_ID, subscriber(undefined, 'old-beta-token', ['nos']));
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.deepEqual(ids(), [BARE_ID], 'no second record is created');
    assert.deepEqual(at(BARE_ID)?.topics, ['saoc', 'nos']);
    assert.equal(at(BARE_ID)?.deployEnv, 'beta');
    assert.equal(at(BARE_ID)?.unsubscribeToken, 'old-beta-token', 'the legacy record keeps its token');
  });

  it('NI7b a beta sign-up for an address with a stamped-beta bare record updates it in place', async () => {
    seed(BARE_ID, subscriber('beta', BETA_TOKEN, ['nos']));
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.deepEqual(ids(), [BARE_ID]);
    assert.deepEqual(at(BARE_ID)?.topics, ['saoc', 'nos']);
  });

  it('NI12 an unstamped legacy record at the bare id is beta: a beta admin sees it, live does not', async () => {
    seed(BARE_ID, subscriber(undefined, 'old-beta-token'));
    assert.equal(await adminUnsubscribe('live', BARE_ID), HTTP_NOT_FOUND);
    assert.equal(at(BARE_ID)?.status, 'subscribed');
    assert.equal(await adminUnsubscribe('beta', BARE_ID), HTTP_OK);
    assert.equal(at(BARE_ID)?.status, 'unsubscribed');
  });

  it('NI12b a bare record with a malformed stamp is beta: managed from beta, invisible to a live admin', async () => {
    seed(BARE_ID, subscriber('staging', BETA_TOKEN));
    assert.equal(await adminUnsubscribe('live', BARE_ID), HTTP_NOT_FOUND);
    assert.equal(at(BARE_ID)?.status, 'subscribed');
    assert.equal(await adminUnsubscribe('beta', BARE_ID), HTTP_OK);
    assert.equal(at(BARE_ID)?.status, 'unsubscribed');
  });
});

// ---------------------------------------------------------------------------------------------
// Blocked: a document at an environment's id whose stamp that environment may not see
// ---------------------------------------------------------------------------------------------

describe('newsletter blocked records', { timeout: FLOOR_MS * 20 }, () => {
  beforeEach(() => resetWorld());

  // A live- id with a stamp live may not see: beta, absent, malformed, empty.
  const LIVE_ID_STAMPS: Array<[string, string | undefined]> = [
    ['beta', 'beta'],
    ['no stamp', undefined],
    ['malformed', 'staging'],
    ['empty', ''],
  ];

  for (const [label, stamp] of LIVE_ID_STAMPS) {
    it(`B1 live sign-up over a live- record stamped ${label} writes nothing and answers as before`, async () => {
      seed(LIVE_ID, subscriber(stamp, 'blocked-token'));
      const before = store.snapshot();
      store.writes.length = 0;
      assert.equal(await subscribe('live'), HTTP_OK);
      assert.deepEqual(store.snapshot(), before, 'the blocked record was overwritten or a sibling written');
      assert.deepEqual(store.writes, []);
    });

    it(`B2 live unsubscribe by email over a live- record stamped ${label} changes nothing`, async () => {
      seed(LIVE_ID, subscriber(stamp, 'blocked-token'));
      const before = store.snapshot();
      assert.equal(await unsubscribeByEmail('live'), HTTP_OK, 'email form answers a blocked record as it does an unknown address');
      assert.deepEqual(store.snapshot(), before);
      assert.deepEqual(store.writes, []);
    });

    it(`B3 live admin unsubscribe of a live- record stamped ${label} is not found and changes nothing`, async () => {
      seed(LIVE_ID, subscriber(stamp, 'blocked-token'));
      const before = store.snapshot();
      assert.equal(await adminUnsubscribe('live', LIVE_ID), HTTP_NOT_FOUND);
      assert.deepEqual(store.snapshot(), before);
      assert.deepEqual(store.writes, []);
      assert.deepEqual(await adminBody('live', LIVE_ID), await adminBody('live', MISSING_ID), 'a misfiled record answers exactly as an id that does not exist');
    });

    it(`B9 a live- record stamped ${label} is in neither list, neither count, and the beta side never reads it`, async () => {
      seed(LIVE_ID, subscriber(stamp, 'blocked-token'));
      assert.deepEqual((await listAllSubscribers('live')).map((row) => row.id), []);
      assert.deepEqual((await listAllSubscribers('beta')).map((row) => row.id), []);
      assert.deepEqual((await listAllSubscribers('local')).map((row) => row.id), []);
      assert.equal(await countSubscribedSubscribers('live'), 0);
      assert.equal(await countSubscribedSubscribers('beta'), 0);
    });

    it(`B10 the token of a live- record stamped ${label} still finds its own document and acts on it only`, async () => {
      const misfiledToken = generateUnsubscribeToken();
      seed(LIVE_ID, subscriber(stamp, misfiledToken));
      store.writes.length = 0;
      // The classification (envOfFormRecord) gives this document the environment 'beta': it is acted on, and nothing else is.
      assert.equal(await unsubscribeByToken('live', misfiledToken), HTTP_OK);
      assert.equal(at(LIVE_ID)?.status, 'unsubscribed');
      assert.deepEqual(ids(), [LIVE_ID]);
    });
  }

  it('B4 beta sign-up over a bare record stamped live writes nothing and never overwrites it', async () => {
    seed(BARE_ID, subscriber('live', 'live-owned-token'));
    const before = store.snapshot();
    assert.equal(await subscribe('beta'), HTTP_OK);
    assert.deepEqual(store.snapshot(), before, 'beta overwrote or wrote beside a bare record stamped live');
    assert.deepEqual(store.writes, []);
  });

  it('B5 beta unsubscribe by email over a bare record stamped live changes nothing', async () => {
    seed(BARE_ID, subscriber('live', 'live-owned-token'));
    const before = store.snapshot();
    assert.equal(await unsubscribeByEmail('beta'), HTTP_OK);
    assert.deepEqual(store.snapshot(), before);
    assert.deepEqual(store.writes, []);
  });

  it('B6 beta admin unsubscribe of a bare record stamped live is not found and changes nothing', async () => {
    seed(BARE_ID, subscriber('live', 'live-owned-token'));
    const before = store.snapshot();
    assert.equal(await adminUnsubscribe('beta', BARE_ID), HTTP_NOT_FOUND);
    assert.deepEqual(store.snapshot(), before);
    assert.deepEqual(store.writes, []);
    assert.deepEqual(await adminBody('beta', BARE_ID), await adminBody('beta', MISSING_ID), 'answers exactly as an id that does not exist');
  });

  it('B6b a bare record stamped live is in neither list and neither count', async () => {
    seed(BARE_ID, subscriber('live', 'stray-token'));
    store.clearReads();
    assert.deepEqual((await listAllSubscribers('live')).map((row) => row.id), [], 'live listed a bare-id document');
    assert.ok(queriesRun().some((query) => query.wheres.includes('deployEnv == live')), 'the live stamp query was not issued');
    assert.deepEqual((await listAllSubscribers('beta')).map((row) => row.id), []);
    assert.equal(await countSubscribedSubscribers('live'), 0);
    assert.equal(await countSubscribedSubscribers('beta'), 0);
  });

  it('B7 a live sign-up still gets its own live- record beside a bare record stamped live', async () => {
    seed(BARE_ID, subscriber('live', 'stray-token'));
    const strayBefore = raw(BARE_ID);
    store.clearReads();
    assert.equal(await subscribe('live'), HTTP_OK);
    assert.ok(!idsRead().includes(BARE_ID), 'live read the bare id');
    assert.equal(raw(BARE_ID), strayBefore);
    assert.equal(at(LIVE_ID)?.deployEnv, 'live');
  });

  it('B8 an unknown environment reads and writes nothing in the subscriber collection', async () => {
    seed(BARE_ID, subscriber('beta', BETA_TOKEN));
    seed(LIVE_ID, subscriber('live', LIVE_TOKEN));
    const before = store.snapshot();
    store.clearReads();
    store.writes.length = 0;
    assert.equal(await subscribe('unknown'), HTTP_FORBIDDEN);
    assert.equal(await unsubscribeByEmail('unknown'), HTTP_FORBIDDEN);
    // Observed today: the admin route's own refusal for a host it does not know is 403 as well.
    assert.equal(await adminUnsubscribe('unknown', BARE_ID), HTTP_FORBIDDEN);
    assert.equal(await adminUnsubscribe('unknown', LIVE_ID), HTTP_FORBIDDEN);
    assert.deepEqual(idsRead(), [], 'an unknown environment read a subscriber document');
    assert.deepEqual(queriesRun(), [], 'an unknown environment queried the subscriber collection');
    assert.deepEqual(store.writes, []);
    assert.deepEqual(store.snapshot(), before);
  });
});

// ---------------------------------------------------------------------------------------------
// The full matrix: one address with a live record and a beta record; each environment's
// operation changes only its own record.
// ---------------------------------------------------------------------------------------------

interface Operation {
  name: string;
  seedTopics: string[];
  run(side: Side): Promise<number>;
  /** True when the record shows this operation's effect. */
  changed(doc: Record<string, unknown> | undefined): boolean;
}

const TOKENS: Record<Side, string> = { beta: BETA_TOKEN, live: LIVE_TOKEN };
const OWN_ID: Record<Side, string> = { beta: BARE_ID, live: LIVE_ID };

const OPERATIONS: Operation[] = [
  {
    name: 'subscribe',
    seedTopics: ['saoc'],
    run: (side) => subscribe(side, EMAIL, ['nos']),
    changed: (doc) => Array.isArray(doc?.topics) && doc.topics.includes('nos'),
  },
  {
    name: 'preferences by link',
    seedTopics: ['saoc', 'nos'],
    run: (side) => preferencesByToken(side, TOKENS[side], ['saoc']),
    changed: (doc) => Array.isArray(doc?.topics) && !doc.topics.includes('nos'),
  },
  {
    name: 'unsubscribe by link',
    seedTopics: ['saoc'],
    run: (side) => unsubscribeByToken(side, TOKENS[side]),
    changed: (doc) => doc?.status === 'unsubscribed',
  },
  {
    name: 'unsubscribe by email form',
    seedTopics: ['saoc'],
    run: (side) => unsubscribeByEmail(side),
    changed: (doc) => doc?.status === 'unsubscribed',
  },
  {
    name: 'admin unsubscribe',
    seedTopics: ['saoc'],
    run: (side) => adminUnsubscribe(side, OWN_ID[side]),
    changed: (doc) => doc?.status === 'unsubscribed',
  },
];

describe('newsletter matrix: a live and a beta record for one address', { timeout: FLOOR_MS * 40 }, () => {
  beforeEach(() => resetWorld());

  for (const operation of OPERATIONS) {
    for (const side of SIDES) {
      const other: Side = side === 'beta' ? 'live' : 'beta';
      it(`M ${operation.name} from ${side} changes only the ${side} record`, async () => {
        seed(LIVE_ID, subscriber('live', LIVE_TOKEN, operation.seedTopics));
        seed(BARE_ID, subscriber('beta', BETA_TOKEN, operation.seedTopics));
        const otherBefore = raw(OWN_ID[other]);
        assert.equal(await operation.run(side), HTTP_OK);
        assert.ok(operation.changed(at(OWN_ID[side])), `${operation.name} did not change the ${side} record`);
        assert.equal(raw(OWN_ID[other]), otherBefore, `${operation.name} on ${side} changed the ${other} record`);
        assert.deepEqual(ids(), [BARE_ID, LIVE_ID].sort(), 'a document was added or removed');
      });
    }
  }

  it('M-token a beta record\'s link opened on the live host acts on the beta record only', async () => {
    seed(LIVE_ID, subscriber('live', LIVE_TOKEN, ['saoc', 'nos']));
    seed(BARE_ID, subscriber('beta', BETA_TOKEN, ['saoc', 'nos']));
    const liveBefore = raw(LIVE_ID);
    assert.equal(await preferencesByToken('live', BETA_TOKEN, ['saoc']), HTTP_OK);
    assert.deepEqual(at(BARE_ID)?.topics, ['saoc']);
    assert.equal(raw(LIVE_ID), liveBefore);
    assert.equal(await unsubscribeByToken('live', BETA_TOKEN), HTTP_OK);
    assert.equal(at(BARE_ID)?.status, 'unsubscribed');
    assert.equal(raw(LIVE_ID), liveBefore);
  });

  it('M-token a live record\'s link opened on the beta host acts on the live record only', async () => {
    seed(LIVE_ID, subscriber('live', LIVE_TOKEN, ['saoc', 'nos']));
    seed(BARE_ID, subscriber('beta', BETA_TOKEN, ['saoc', 'nos']));
    const betaBefore = raw(BARE_ID);
    assert.equal(await preferencesByToken('beta', LIVE_TOKEN, ['saoc']), HTTP_OK);
    assert.deepEqual(at(LIVE_ID)?.topics, ['saoc']);
    assert.equal(raw(BARE_ID), betaBefore);
    assert.equal(await unsubscribeByToken('beta', LIVE_TOKEN), HTTP_OK);
    assert.equal(at(LIVE_ID)?.status, 'unsubscribed');
    assert.equal(raw(BARE_ID), betaBefore);
  });

  it('M-admin an admin id from the other environment is not found and changes nothing', async () => {
    seed(LIVE_ID, subscriber('live', LIVE_TOKEN));
    seed(BARE_ID, subscriber('beta', BETA_TOKEN));
    const before = store.snapshot();
    assert.equal(await adminUnsubscribe('live', BARE_ID), HTTP_NOT_FOUND);
    assert.equal(await adminUnsubscribe('beta', LIVE_ID), HTTP_NOT_FOUND);
    assert.deepEqual(store.snapshot(), before);
  });
});

// ---------------------------------------------------------------------------------------------
// Lists and counts
// ---------------------------------------------------------------------------------------------

describe('newsletter lists and counts', { timeout: FLOOR_MS * 20 }, () => {
  beforeEach(() => resetWorld());

  const idFor = (address: string): string => newsletterDocId(address);

  function seedMixed(): { liveIds: string[]; notLiveIds: string[] } {
    const live = ['a@example.test', 'b@example.test'];
    const liveIds = live.map((address) => `live-${idFor(address)}`);
    seed(liveIds[0], subscriber('live', generateUnsubscribeToken(), ['saoc'], live[0]));
    seed(liveIds[1], { ...subscriber('live', generateUnsubscribeToken(), ['saoc'], live[1]), status: 'unsubscribed' });
    const notLive: Array<[string, string | undefined]> = [
      ['c@example.test', undefined],
      ['d@example.test', 'beta'],
      ['e@example.test', 'staging'],
    ];
    const notLiveIds = notLive.map(([address]) => idFor(address));
    notLive.forEach(([address, stamp], index) => seed(notLiveIds[index], subscriber(stamp, generateUnsubscribeToken(), ['saoc'], address)));
    // Misfiled: shown in neither list. A live- id with a non-live stamp, and a bare id stamped live.
    seed(`live-${idFor('m1@example.test')}`, subscriber('beta', generateUnsubscribeToken(), ['saoc'], 'm1@example.test'));
    seed(`live-${idFor('m2@example.test')}`, subscriber(undefined, generateUnsubscribeToken(), ['saoc'], 'm2@example.test'));
    seed(idFor('m3@example.test'), subscriber('live', generateUnsubscribeToken(), ['saoc'], 'm3@example.test'));
    return { liveIds, notLiveIds };
  }

  it('L1 the live list is a stamp-equality query and never a whole-collection read', async () => {
    const { liveIds } = seedMixed();
    store.clearReads();
    const rows = await listAllSubscribers('live');
    assert.deepEqual(rows.map((row) => row.id).sort(), [...liveIds].sort());
    const queries = queriesRun();
    assert.ok(queries.length > 0, 'positive control: the recorder saw the list query');
    for (const query of queries) {
      assert.ok(query.wheres.includes('deployEnv == live'), `a live list query without the live stamp: ${JSON.stringify(query)}`);
    }
  });

  it('L2 the live count is the same stamp query and equals the subscribed live rows', async () => {
    seedMixed();
    store.clearReads();
    const count = await countSubscribedSubscribers('live');
    for (const query of queriesRun()) assert.ok(query.wheres.includes('deployEnv == live'), JSON.stringify(query));
    assert.ok(queriesRun().length > 0, 'positive control: the recorder saw a query');
    const rows = await listAllSubscribers('live');
    assert.equal(count, rows.filter((row) => row.status === 'subscribed').length);
    assert.equal(count, 1);
  });

  it('L3 the beta list is every not-live document, one row per document, and no live document', async () => {
    const { notLiveIds } = seedMixed();
    const rows = await listAllSubscribers('beta');
    assert.deepEqual(rows.map((row) => row.id).sort(), [...notLiveIds].sort());
    assert.ok(rows.every((row) => !row.id.startsWith('live-')), 'the beta list shows a live- document');
    assert.equal(new Set(rows.map((row) => row.email)).size, rows.length, 'one row per address');
  });

  it('L4 the beta count equals the list rows (all subscribed) and the local list is the same set', async () => {
    seedMixed();
    const betaRows = await listAllSubscribers('beta');
    assert.equal(await countSubscribedSubscribers('beta'), betaRows.length);
    const localRows = await listAllSubscribers('local');
    assert.deepEqual(localRows.map((row) => row.id).sort(), betaRows.map((row) => row.id).sort());
    assert.equal(await countSubscribedSubscribers('local'), localRows.length);
  });

  it('L5 the count never counts an unsubscribed row, on either side', async () => {
    seedMixed();
    seed(idFor('f@example.test'), { ...subscriber('beta', generateUnsubscribeToken(), ['saoc'], 'f@example.test'), status: 'unsubscribed' });
    const betaRows = await listAllSubscribers('beta');
    assert.equal(await countSubscribedSubscribers('beta'), betaRows.filter((row) => row.status === 'subscribed').length);
    assert.equal(betaRows.length, 4);
    assert.equal(await countSubscribedSubscribers('beta'), 3);
  });

  it('L6 an address with both a live and a beta record is one row on each side', async () => {
    seed(LIVE_ID, subscriber('live', LIVE_TOKEN));
    seed(BARE_ID, subscriber('beta', BETA_TOKEN));
    assert.deepEqual((await listAllSubscribers('live')).map((row) => row.id), [LIVE_ID]);
    assert.deepEqual((await listAllSubscribers('beta')).map((row) => row.id), [BARE_ID]);
  });

  it('L7 an unknown environment lists nothing and reads nothing', async () => {
    seedMixed();
    store.clearReads();
    assert.deepEqual(await listAllSubscribers('unknown'), []);
    assert.equal(await countSubscribedSubscribers('unknown'), 0);
    assert.deepEqual(queriesRun(), [], 'an unknown environment queried the subscriber collection');
  });
});

// ---------------------------------------------------------------------------------------------
// Crafted addresses cannot make a beta id equal a live id
// ---------------------------------------------------------------------------------------------

describe('newsletter crafted addresses', { timeout: FLOOR_MS * 40 }, () => {
  beforeEach(() => resetWorld());

  const CRAFTED = [
    'Reader@Example.Test',
    'reader+tag@example.test',
    'reader@example.test.',
    'rëader@example.test',
    'live-reader@example.test',
    `live-${BARE_ID}@example.test`,
    'LIVE-READER@EXAMPLE.TEST',
  ];

  for (const address of CRAFTED) {
    it(`C beta and live ids differ for ${address}`, async () => {
      const normalised = normaliseNewsletterEmail(address);
      if (normalised !== null) {
        const betaId = newsletterDocIdFor(normalised, 'beta');
        const liveId = newsletterDocIdFor(normalised, 'live');
        assert.notEqual(betaId, liveId);
        assert.match(betaId, /^[0-9a-f]{64}$/, 'the beta id is a bare hash');
        assert.ok(!betaId.startsWith('live-'), 'a beta id looks like a live id');
        assert.equal(liveId, `live-${betaId}`);
      }
      // Through the routes: whatever the validator accepts lands at exactly one id per environment.
      const betaStatus = await subscribe('beta', address);
      const liveStatus = await subscribe('live', address);
      assert.equal(betaStatus, liveStatus, 'the two environments disagree about this address');
      if (normalised === null) {
        assert.deepEqual(ids(), [], 'a refused address wrote a document');
        return;
      }
      assert.deepEqual(ids(), [newsletterDocIdFor(normalised, 'beta'), newsletterDocIdFor(normalised, 'live')].sort());
      assert.equal(at(newsletterDocIdFor(normalised, 'beta'))?.deployEnv, 'beta');
      assert.equal(at(newsletterDocIdFor(normalised, 'live'))?.deployEnv, 'live');
    });
  }

  it('C-collide no pair of crafted addresses produces a beta id equal to another address\'s live id', () => {
    const betaIds = new Map<string, string>();
    const liveIds = new Map<string, string>();
    for (const address of CRAFTED) {
      const normalised = normaliseNewsletterEmail(address);
      if (normalised === null) continue;
      betaIds.set(newsletterDocIdFor(normalised, 'beta'), normalised);
      liveIds.set(newsletterDocIdFor(normalised, 'live'), normalised);
    }
    for (const [betaId, address] of betaIds) {
      assert.ok(!liveIds.has(betaId), `${address} has a beta id that is a live id`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Unknown environment on ALL SIX newsletter routes: refused first, nothing read, opened or written.
// Token links are environment-blind between KNOWN environments only.
// ---------------------------------------------------------------------------------------------

interface HostVariant {
  name: string;
  host: string;
  forwardedHost?: string;
  /** A non-browser client sends no Origin, so it passes the cross-site guard and reaches the environment check. */
  noOrigin?: boolean;
}

// A host that is not on the table, and two where Host and X-Forwarded-Host disagree (a disagreement is unknown).
const UNKNOWN_VARIANTS: HostVariant[] = [
  { name: 'an unknown host', host: HOSTS.unknown },
  { name: 'the live host with a beta X-Forwarded-Host', host: HOSTS.live, forwardedHost: HOSTS.beta },
  { name: 'an unknown host with a beta X-Forwarded-Host', host: HOSTS.unknown, forwardedHost: HOSTS.beta },
];

function requestFor(variant: HostVariant, method: 'POST' | 'GET', url: string, body?: unknown): NextRequest {
  currentHost = variant.host;
  requestCount += 1;
  return new NextRequest(`https://${variant.host}${url}`, {
    method,
    headers: {
      host: variant.host,
      ...(variant.forwardedHost === undefined ? {} : { 'x-forwarded-host': variant.forwardedHost }),
      'content-type': 'application/json',
      ...(variant.noOrigin === true ? {} : { origin: `https://${variant.host}` }),
      'x-forwarded-for': `10.3.${Math.floor(requestCount / 250)}.${requestCount % 250}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

type CsvRoute = { GET: (req: NextRequest) => Promise<Response> };

interface SixRoute {
  name: string;
  /** The refusal body: JSON for the five JSON routes, plain text for the export. */
  refusal: string;
  call(variant: HostVariant): Promise<Response>;
}

const SIX_ROUTES: SixRoute[] = [
  {
    name: 'subscribe',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/newsletter/subscribe/route').POST(requestFor(variant, 'POST', '/api/newsletter/subscribe', { email: EMAIL, source: 'saoc-footer', topics: ['saoc'] })),
  },
  {
    name: 'unsubscribe by email form',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/newsletter/unsubscribe-email/route').POST(requestFor(variant, 'POST', '/api/newsletter/unsubscribe-email', { email: EMAIL })),
  },
  {
    name: 'one-click unsubscribe (live token)',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/newsletter/unsubscribe/route').POST(requestFor(variant, 'POST', '/api/newsletter/unsubscribe', { token: LIVE_TOKEN })),
  },
  {
    name: 'one-click unsubscribe (beta token)',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/newsletter/unsubscribe/route').POST(requestFor(variant, 'POST', '/api/newsletter/unsubscribe', { token: BETA_TOKEN })),
  },
  {
    name: 'preferences by token (live token)',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/newsletter/preferences/route').POST(requestFor(variant, 'POST', '/api/newsletter/preferences', { token: LIVE_TOKEN, topics: [] })),
  },
  {
    name: 'preferences by token (beta token)',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/newsletter/preferences/route').POST(requestFor(variant, 'POST', '/api/newsletter/preferences', { token: BETA_TOKEN, topics: [] })),
  },
  {
    name: 'admin unsubscribe (live id)',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/admin/newsletter/unsubscribe/route').POST(requestFor(variant, 'POST', '/api/admin/newsletter/unsubscribe', { id: LIVE_ID, topics: ['saoc'] })),
  },
  {
    name: 'admin unsubscribe (bare id)',
    refusal: '{"error":"Forbidden"}',
    call: (variant) => load('app/api/admin/newsletter/unsubscribe/route').POST(requestFor(variant, 'POST', '/api/admin/newsletter/unsubscribe', { id: BARE_ID, topics: ['saoc'] })),
  },
  {
    name: 'admin export-csv',
    refusal: 'Forbidden',
    call: (variant) => (load('app/api/admin/newsletter/export-csv/route') as unknown as CsvRoute).GET(requestFor(variant, 'GET', '/api/admin/newsletter/export-csv')),
  },
];

describe('newsletter: unknown environment refused first on every route', { timeout: FLOOR_MS * 60 }, () => {
  beforeEach(() => {
    resetWorld();
    seed(LIVE_ID, subscriber('live', LIVE_TOKEN));
    seed(BARE_ID, subscriber('beta', BETA_TOKEN));
    store.clearReads();
  });

  for (const route of SIX_ROUTES) {
    // Admin routes run the cross-site guard first, which already refuses a browser Origin from an
    // unknown host. A non-browser client (no Origin) passes it, so the environment check itself is
    // what refuses: both shapes are pinned.
    const shapes = route.name.startsWith('admin') ? [false, true] : [false];
    for (const variant of shapes.flatMap((noOrigin) => UNKNOWN_VARIANTS.map((v) => ({ ...v, name: noOrigin ? `${v.name} (no Origin)` : v.name, noOrigin })))) {
      it(`U ${route.name} from ${variant.name}: 403 ${route.refusal}, no read, query, transaction or write, records untouched`, async () => {
        const before = store.snapshot();
        const response = await route.call(variant);
        assert.equal(response.status, HTTP_FORBIDDEN);
        const body = await response.text();
        assert.equal(body, route.refusal);
        assert.ok(!body.includes(EMAIL), 'the refusal carries an address');
        assert.deepEqual(store.reads, [], 'a document was read');
        assert.deepEqual(store.queries, [], 'a query ran');
        assert.equal(store.transactions, 0, 'a transaction was opened');
        assert.deepEqual(store.writes, [], 'a write reached the store');
        assert.deepEqual(store.snapshot(), before);
        assert.equal(at(LIVE_ID)?.status, 'subscribed');
        assert.equal(at(BARE_ID)?.status, 'subscribed');
      });
    }
  }

  it('U-csv with no session an unknown host is still answered 401, with nothing read', async () => {
    session.current = { ok: false, reason: 'no-session' };
    const response = await SIX_ROUTES[SIX_ROUTES.length - 1].call({ ...UNKNOWN_VARIANTS[0], noOrigin: true });
    assert.equal(response.status, 401);
    assert.equal(await response.text(), 'Unauthorized');
    assert.deepEqual(store.reads, []);
    assert.deepEqual(store.queries, []);
    assert.equal(store.transactions, 0);
  });

  it('U-csv an unknown host never receives a CSV body, and a known host does', async () => {
    const refused = await SIX_ROUTES[SIX_ROUTES.length - 1].call(UNKNOWN_VARIANTS[0]);
    assert.equal(refused.headers.get('cache-control'), 'no-store');
    assert.ok(!(await refused.clone().text()).includes('@'), 'the refusal looks like a CSV');
    for (const side of SIDES) {
      const response = await (load('app/api/admin/newsletter/export-csv/route') as unknown as CsvRoute).GET(
        requestFor({ name: side, host: HOSTS[side] }, 'GET', '/api/admin/newsletter/export-csv'),
      );
      assert.equal(response.status, HTTP_OK);
      assert.ok((await response.text()).includes(EMAIL), `${side} export lost its own record`);
    }
  });
});

describe('newsletter: the same six requests from the known hosts behave as before', { timeout: FLOOR_MS * 60 }, () => {
  beforeEach(() => resetWorld());

  for (const side of SIDES) {
    it(`K requests from the ${side} host are answered 200, and the token routes act on the token's own record`, async () => {
      seed(LIVE_ID, subscriber('live', LIVE_TOKEN, ['saoc', 'nos']));
      seed(BARE_ID, subscriber('beta', BETA_TOKEN, ['saoc', 'nos']));
      const variant: HostVariant = { name: side, host: HOSTS[side] };
      const ownId = OWN_ID[side];
      const otherId = OWN_ID[side === 'beta' ? 'live' : 'beta'];
      const otherToken = TOKENS[side === 'beta' ? 'live' : 'beta'];
      // preferences with the OTHER environment's token, opened on this host: acts on that token's record only.
      const prefs = await load('app/api/newsletter/preferences/route').POST(requestFor(variant, 'POST', '/api/newsletter/preferences', { token: otherToken, topics: ['saoc'] }));
      assert.equal(prefs.status, HTTP_OK);
      assert.deepEqual(at(otherId)?.topics, ['saoc']);
      assert.deepEqual(at(ownId)?.topics, ['saoc', 'nos']);
      const oneClick = await load('app/api/newsletter/unsubscribe/route').POST(requestFor(variant, 'POST', '/api/newsletter/unsubscribe', { token: otherToken }));
      assert.equal(oneClick.status, HTTP_OK);
      assert.equal(at(otherId)?.status, 'unsubscribed');
      assert.equal(at(ownId)?.status, 'subscribed');
      const admin = await load('app/api/admin/newsletter/unsubscribe/route').POST(requestFor(variant, 'POST', '/api/admin/newsletter/unsubscribe', { id: ownId, topics: ['saoc'] }));
      assert.equal(admin.status, HTTP_OK);
      for (const route of SIX_ROUTES.filter((candidate) => ['subscribe', 'unsubscribe by email form'].includes(candidate.name))) {
        const response = await route.call(variant);
        assert.equal(response.status, HTTP_OK, `${route.name} from ${side}`);
      }
      const csv = await (load('app/api/admin/newsletter/export-csv/route') as unknown as CsvRoute).GET(requestFor(variant, 'GET', '/api/admin/newsletter/export-csv'));
      assert.equal(csv.status, HTTP_OK);
    });
  }
});
