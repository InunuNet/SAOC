// Live/beta split F3 — host routing, wall, hops, admin origins, mail links, deploy config.
// Row ids HR1..HR25 follow goldens/route-behaviour.md. Run: pnpm exec tsx --test <this file>.
// robots.ts and sitemap.ts read next/headers, which needs a request scope, so HR16-HR19 assert the
// decision they make (wallPolicy and originsFor for the request's environment) rather than the
// route handler itself.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { NextRequest } from 'next/server';

import { isSameSiteAdminRequest } from '../admin-request-guard';
import { crossSiteHref, doorRefusesEnvironment, hostContext, originsFor, wallPolicy } from '../deploy-env';
import { opensInNewTab } from '../link-target';
import { requestSiteUrl } from '../request-origins';
import { GET as goGet } from '../../app/go/[...path]/route';
import { proxy } from '../../proxy';

const SITE_HOST_BETA = 'beta.saoc.co.za';
const SITE_HOST_LIVE = 'saoc.co.za';
const SITE_HOST_NOS = 'nos.saoc.co.za';
const SITE_HOST_WWW = 'www.saoc.co.za';

const USER = 'wall-user';
const PASSWORD = 'wall-password';
const CREDS = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;
const EXEMPT_WEBHOOKS = [
  '/api/tickets/itn',
  '/api/tickets/ozow-itn',
  '/api/vendors/stand-payment/payfast-itn',
  '/api/vendors/stand-payment/ozow-itn',
  '/api/revalidate',
  '/api/admin/reconcile-orders',
  '/api/csp-report',
];
const HOSTED_ONLY_HOST = 'saoc-prod-1.europe-west4.run.app';

type Env = Record<string, string | undefined>;

async function withEnv<T>(env: Env, run: () => Promise<T>): Promise<T> {
  const keys = [
    'NODE_ENV',
    'SITE_PUBLIC_LAUNCH',
    'BETA_BASIC_AUTH_USER',
    'BETA_BASIC_AUTH_PASSWORD',
    'K_SERVICE',
  ];
  const mutable = process.env as Record<string, string | undefined>;
  const saved = keys.map((key) => [key, mutable[key]] as const);
  for (const key of keys) delete mutable[key];
  const wanted: Env = {
    NODE_ENV: 'production',
    BETA_BASIC_AUTH_USER: USER,
    BETA_BASIC_AUTH_PASSWORD: PASSWORD,
    ...env,
  };
  for (const [key, value] of Object.entries(wanted)) {
    if (value !== undefined) mutable[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete mutable[key];
      else mutable[key] = value;
    }
  }
}

function get(host: string, pathAndQuery: string, headers: Record<string, string> = {}, method = 'GET') {
  return new NextRequest(`https://${host}${pathAndQuery}`, { method, headers: { host, ...headers } });
}

function noindex(response: Response): boolean {
  return /noindex/i.test(response.headers.get('x-robots-tag') ?? '');
}

const LAUNCHED = { SITE_PUBLIC_LAUNCH: 'true' };

/**
 * A hop is two steps since 74e384b4: the proxy lets it through the wall (no redirect of its own, so
 * Next cannot relativise it) and app/go/[...path]/route.ts sends the 308. Follows both and returns
 * the route's answer; the proxy step must be a pass-through, never a redirect or a refusal.
 */
async function followHop(host: string, pathAndQuery: string, headers: Record<string, string> = {}): Promise<Response> {
  const passed = await proxy(get(host, pathAndQuery, headers));
  assert.equal(passed.headers.get('location'), null, 'the proxy does not redirect a hop');
  assert.equal(passed.headers.get('x-middleware-next'), '1', 'the proxy passes the hop on to the route');
  return goGet(get(host, pathAndQuery, headers));
}

test('HR1 beta without credentials is 401 and noindex even when launched', async () => {
  await withEnv(LAUNCHED, async () => {
    const response = await proxy(get('beta.saoc.co.za', '/'));
    assert.equal(response.status, 401);
    // The beta wall no longer asks the browser for a password: no challenge header.
    assert.equal(response.headers.get('www-authenticate'), null);
    assert.equal(noindex(response), true);
    assert.equal(response.headers.get('cache-control'), 'private, no-store, max-age=0');
  });
});

test('HR2 beta with credentials passes, noindex, wall cookie, x-site saoc', async () => {
  await withEnv(LAUNCHED, async () => {
    const response = await proxy(get('beta.saoc.co.za', '/', { authorization: CREDS }));
    assert.notEqual(response.status, 401);
    assert.equal(noindex(response), true);
    assert.match(response.headers.get('set-cookie') ?? '', /saoc_beta_wall=1/);
    assert.equal(response.headers.get('x-site'), 'saoc');
  });
});

test('HR3 beta.nos with credentials is the show site, noindex', async () => {
  await withEnv({}, async () => {
    const response = await proxy(get('beta.nos.saoc.co.za', '/', { authorization: CREDS }));
    assert.equal(response.headers.get('x-site'), 'nos');
    assert.equal(noindex(response), true);
    assert.match(response.headers.get('x-middleware-rewrite') ?? '', /\/national-show$/);
  });
});

test('HR4 live stays walled until SITE_PUBLIC_LAUNCH is set (proof: before go-live)', async () => {
  for (const flag of [undefined, '', 'TRUE', '1', 'yes', 'false']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      const response = await proxy(get('saoc.co.za', '/'));
      assert.equal(response.status, 401, `flag ${String(flag)}`);
      assert.equal(noindex(response), true);
    });
  }
  await withEnv({}, async () => {
    const response = await proxy(get('nos.saoc.co.za', '/'));
    assert.equal(response.status, 401);
  });
});

test('HR5 live after launch is open, indexable, uncookied', async () => {
  await withEnv(LAUNCHED, async () => {
    const response = await proxy(get('saoc.co.za', '/'));
    assert.notEqual(response.status, 401);
    assert.equal(response.headers.get('x-robots-tag'), null);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('x-site'), 'saoc');
  });
});

test('HR6 live NOS after launch is open and x-site nos', async () => {
  await withEnv(LAUNCHED, async () => {
    const response = await proxy(get('nos.saoc.co.za', '/'));
    assert.notEqual(response.status, 401);
    assert.equal(response.headers.get('x-site'), 'nos');
    assert.equal(response.headers.get('x-robots-tag'), null);
  });
});

test('HR7 a platform-only host is 401 and credentials are not accepted', async () => {
  await withEnv(LAUNCHED, async () => {
    for (const authorization of [undefined, CREDS]) {
      const response = await proxy(
        get(HOSTED_ONLY_HOST, '/', authorization ? { authorization } : {}),
      );
      assert.equal(response.status, 401);
      assert.equal(noindex(response), true);
    }
  });
});

test('HR8 disagreeing Host and X-Forwarded-Host are unknown and 401', async () => {
  await withEnv(LAUNCHED, async () => {
    const response = await proxy(
      get('beta.saoc.co.za', '/', { 'x-forwarded-host': 'saoc.co.za' }),
    );
    assert.equal(response.status, 401);
    const comma = await proxy(
      get('saoc.co.za', '/', { 'x-forwarded-host': 'saoc.co.za, beta.saoc.co.za' }),
    );
    assert.equal(comma.status, 401);
  });
});

test('HR8b the public name in X-Forwarded-Host decides when Host is the platform name', async () => {
  await withEnv(LAUNCHED, async () => {
    const response = await proxy(
      get(HOSTED_ONLY_HOST, '/', { 'x-forwarded-host': 'saoc.co.za' }),
    );
    assert.notEqual(response.status, 401);
    assert.equal(response.headers.get('x-site'), 'saoc');
  });
});

test('HR9 the six exempt webhook paths pass on a platform-only host', async () => {
  await withEnv({}, async () => {
    for (const webhookPath of EXEMPT_WEBHOOKS) {
      const response = await proxy(get(HOSTED_ONLY_HOST, webhookPath, {}, 'POST'));
      assert.notEqual(response.status, 401, webhookPath);
    }
  });
});

test('HR26 exempt paths: table and platform hosts pass; foreign or malformed hosts get 401', async () => {
  await withEnv({}, async () => {
    for (const webhookPath of EXEMPT_WEBHOOKS) {
      for (const host of ['saoc.co.za', 'nos.saoc.co.za', 'beta.saoc.co.za', 'beta.nos.saoc.co.za']) {
        const ok = await proxy(get(host, webhookPath, {}, 'POST'));
        assert.notEqual(ok.status, 401, `${host} ${webhookPath}`);
      }
      const platform = await proxy(get(HOSTED_ONLY_HOST, webhookPath, {}, 'POST'));
      assert.notEqual(platform.status, 401, `platform ${webhookPath}`);
      const bare = await proxy(get(HOSTED_ONLY_HOST, webhookPath, { 'x-forwarded-host': '' }, 'POST'));
      assert.equal(bare.status, 401, `empty forwarded ${webhookPath}`);
      const cases: Record<string, string>[] = [
        { host: 'evil.example', 'x-forwarded-host': 'evil.example' },
        { host: 'evil.example' },
        { host: HOSTED_ONLY_HOST, 'x-forwarded-host': 'evil.example' },
        { host: 'saoc.co.za', 'x-forwarded-host': 'evil.example' },
        { host: 'bad host!' },
        { host: 'saoc.co.za', 'x-forwarded-host': 'a,b' },
        { host: HOSTED_ONLY_HOST, 'x-forwarded-host': 'a,b' },
        { host: 'saoc.co.za', 'x-forwarded-host': 'saoc.co.za, evil.example' },
      ];
      for (const headers of cases) {
        const response = await proxy(get('saoc.co.za', webhookPath, headers, 'POST'));
        assert.equal(response.status, 401, `${JSON.stringify(headers)} ${webhookPath}`);
      }
    }
  });
});

test('HR10 www answers 308 to the apex keeping path and query, before the wall', async () => {
  for (const env of [{}, LAUNCHED]) {
    await withEnv(env, async () => {
      const response = await proxy(get('www.saoc.co.za', '/about?x=1'));
      assert.equal(response.status, 308);
      assert.equal(response.headers.get('location'), `https://${SITE_HOST_LIVE}/about?x=1`);
    });
  }
});

test('HR27 www redirect decides one effective host: apex and www mixes are 401, never a self-redirect', async () => {
  await withEnv({}, async () => {
    const mixes: Array<[string, Record<string, string>]> = [
      ['apex host + forwarded www', { host: 'saoc.co.za', 'x-forwarded-host': 'www.saoc.co.za' }],
      ['www host + forwarded apex', { host: 'www.saoc.co.za', 'x-forwarded-host': 'saoc.co.za' }],
    ];
    for (const [label, headers] of mixes) {
      const response = await proxy(get('saoc.co.za', '/members?x=1', headers));
      assert.equal(response.status, 401, label);
      assert.equal(response.headers.get('location'), null, label);
    }
    const both = await proxy(
      get('www.saoc.co.za', '/members?x=1', { 'x-forwarded-host': 'www.saoc.co.za' }),
    );
    assert.equal(both.status, 308);
    assert.equal(both.headers.get('location'), `https://${SITE_HOST_LIVE}/members?x=1`);
    const platformWww = await proxy(
      get(HOSTED_ONLY_HOST, '/members?x=1', { 'x-forwarded-host': 'www.saoc.co.za' }),
    );
    assert.equal(platformWww.status, 308);
    assert.equal(platformWww.headers.get('location'), `https://${SITE_HOST_LIVE}/members?x=1`);
    const platformApex = await proxy(
      get(HOSTED_ONLY_HOST, '/members?x=1', { 'x-forwarded-host': 'saoc.co.za' }),
    );
    assert.notEqual(platformApex.status, 308);
    assert.equal(platformApex.headers.get('location'), null);
  });
});

test('HR11 a hop from beta lands on the beta show origin', async () => {
  await withEnv({}, async () => {
    const response = await followHop('beta.saoc.co.za', '/go/nos/tickets', { authorization: CREDS });
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), 'https://beta.nos.saoc.co.za/tickets');
  });
});

test('HR12 a hop from live lands on the live show origin', async () => {
  await withEnv(LAUNCHED, async () => {
    const response = await followHop('saoc.co.za', '/go/nos/tickets');
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), `https://${SITE_HOST_NOS}/tickets`);
  });
});

test('HR13 the hop runs after the wall', async () => {
  await withEnv({}, async () => {
    const response = await proxy(get('beta.saoc.co.za', '/go/nos/tickets'));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('location'), null);
  });
});

test('HR14 beta.nos non-show path goes to the SAME environment SAOC host', async () => {
  await withEnv({}, async () => {
    const response = await proxy(get('beta.nos.saoc.co.za', '/societies', { authorization: CREDS }));
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), `https://${SITE_HOST_BETA}/societies`);
  });
});

test('HR15 beta SAOC host sends a show path to the beta show host', async () => {
  await withEnv({}, async () => {
    const response = await proxy(
      get('beta.saoc.co.za', '/national-show/visit', { authorization: CREDS }),
    );
    assert.equal(response.status, 308);
    assert.match(response.headers.get('location') ?? '', /^https:\/\/beta\.nos\.saoc\.co\.za\//);
  });
});

test('HR15b hop targets never come from the request: open-redirect shapes stay on fixed origins', async () => {
  await withEnv({}, async () => {
    for (const hostile of [
      '/go/nos//evil.example/x',
      '/go/nos/%2F%2Fevil.example',
      '/go/nos/@evil.example',
      '/go/evil/x',
      '/go/nos/..%2f..%2f',
    ]) {
      const response = await proxy(get('beta.saoc.co.za', hostile, { authorization: CREDS }));
      const location = response.headers.get('location');
      if (location !== null) {
        assert.equal(new URL(location).origin, 'https://beta.nos.saoc.co.za', hostile);
      }
    }
  });
});

test('HR16-HR18 robots decision: beta and pre-launch live disallow, launched live allows', () => {
  assert.equal(wallPolicy('beta', 'true').noindex, true);
  assert.equal(wallPolicy('live', undefined).noindex, true);
  assert.equal(wallPolicy('live', 'true').noindex, false);
  assert.equal(wallPolicy('unknown', 'true').noindex, true);
  assert.equal(wallPolicy('local', 'true').noindex, true);
  assert.equal(originsFor('live').nos, `https://${SITE_HOST_NOS}`);
});

test('HR19 sitemap decision: each environment lists its own origin, unknown lists none', () => {
  assert.equal(originsFor('live').saoc, `https://${SITE_HOST_LIVE}`);
  assert.equal(originsFor('beta').saoc, `https://${SITE_HOST_BETA}`);
  assert.equal(hostContext({ host: 'x.example', hostedRuntime: false }).env, 'unknown');
});

test('HR24 beta.nos /about is the show page: rewrite, x-site nos, no redirect', async () => {
  await withEnv({}, async () => {
    const response = await proxy(get('beta.nos.saoc.co.za', '/about', { authorization: CREDS }));
    assert.equal(response.headers.get('location'), null);
    assert.equal(response.headers.get('x-site'), 'nos');
    assert.match(response.headers.get('x-middleware-rewrite') ?? '', /\/national-show\/about$/);
  });
});

test('HR25 a host outside the table lists nothing and disallows everything', () => {
  const context = hostContext({ host: HOSTED_ONLY_HOST, hostedRuntime: true });
  assert.equal(context.env, 'unknown');
  assert.equal(context.site, null);
  assert.equal(wallPolicy(context.env, 'true').noindex, true);
});

function adminPost(origin: string, host = 'saoc.co.za', secFetchSite?: string): Request {
  const headers: Record<string, string> = { origin, host };
  if (secFetchSite) headers['sec-fetch-site'] = secFetchSite;
  return new Request(`https://${host}/api/admin/tickets/comp`, { method: 'POST', headers });
}

test('HR20 admin POST origins: only the two origins of the request environment pass', async () => {
  await withEnv({}, async () => {
    const liveOrigins = [`https://${SITE_HOST_LIVE}`, `https://${SITE_HOST_NOS}`];
    const betaOrigins = [`https://${SITE_HOST_BETA}`, 'https://beta.nos.saoc.co.za'];
    const hosts: Array<[string, string[]]> = [
      ['saoc.co.za', liveOrigins],
      ['nos.saoc.co.za', liveOrigins],
      ['beta.saoc.co.za', betaOrigins],
      ['beta.nos.saoc.co.za', betaOrigins],
    ];
    for (const [host, own] of hosts) {
      for (const origin of [...liveOrigins, ...betaOrigins]) {
        assert.equal(
          isSameSiteAdminRequest(adminPost(origin, host)),
          own.includes(origin),
          `${host} <- ${origin}`,
        );
      }
      for (const origin of ['https://old.saoc.co.za', `https://${SITE_HOST_WWW}`]) {
        assert.equal(isSameSiteAdminRequest(adminPost(origin, host)), false, `${host} <- ${origin}`);
      }
    }
    assert.equal(isSameSiteAdminRequest(adminPost(`https://${SITE_HOST_LIVE}`, 'evil.example')), false);
  });
});

const ROOT = process.cwd();

function source(relative: string): string {
  return readFileSync(path.join(ROOT, relative), 'utf8');
}

test('HR21 cross-site links are /go hops, never absolute origins', () => {
  const files = [
    'components/chrome/nav-config.ts',
    'components/chrome/SearchOverlay.tsx',
    'components/home/Hero.tsx',
    'components/home/ShowBand.tsx',
    'components/site-chrome/NosFrame.tsx',
    'components/nos-chrome/NosFooter.tsx',
    'lib/mention-entities.ts',
    'components/show/ShowHoldingNote.tsx',
    'components/events/event-link.ts',
    'components/home/NavCards.tsx',
    'lib/search-pages.ts',
  ];
  for (const file of files) {
    const text = source(file);
    assert.doesNotMatch(text, /\b(nosUrl|saocUrl)\(/, file);
    assert.match(text, /crossSiteHref\(/, file);
  }
  assert.equal(crossSiteHref('nos', '/tickets'), '/go/nos/tickets');
  assert.equal(opensInNewTab('/go/nos/tickets', 'saoc'), true);
  assert.equal(opensInNewTab('/go/saoc/contact', 'nos'), true);
  assert.equal(opensInNewTab('/go/nos/tickets', 'nos'), false);
});

test('HR22 mail links point at the sending environment', () => {
  const beta = { headers: new Headers({ host: 'beta.saoc.co.za' }) };
  const live = { headers: new Headers({ host: 'saoc.co.za' }) };
  const pay = '/vendors/payment?token=t';
  assert.equal(
    requestSiteUrl(beta, 'nos', pay),
    'https://beta.nos.saoc.co.za/vendors/payment?token=t',
  );
  assert.equal(requestSiteUrl(live, 'nos', pay), `https://${SITE_HOST_NOS}/vendors/payment?token=t`);
  // Admin hosts: the review links go to the same environment's NOS host.
  assert.equal(
    requestSiteUrl(beta, 'nos', '/admin/vendors'),
    'https://beta.nos.saoc.co.za/admin/vendors',
  );
});

// go-live PR #334 (Brad merges); before it, SITE_PUBLIC_LAUNCH and LIVE_PAYMENTS_ENABLED had to be absent.
// Now they must be declared once, "true", RUNTIME only; the shared checker also rejects a BUILD entry,
// a duplicate, TICKETING_PAYMENTS_LIVE and any NEXT_PUBLIC_ variant.
test('HR23 apphosting.yaml carries the live origins and the launched switches', () => {
  const yaml = source('apphosting.yaml');
  const variables = [...yaml.matchAll(/^\s*- variable: (\S+)\n\s+value: "([^"]*)"/gm)];
  const values = new Map(variables.map((match) => [match[1], match[2]]));
  assert.equal(values.get('NEXT_PUBLIC_SAOC_SITE_URL'), `https://${SITE_HOST_LIVE}`);
  assert.equal(values.get('NEXT_PUBLIC_NOS_SITE_URL'), `https://${SITE_HOST_NOS}`);
  for (const retired of ['SITE_URL', 'BETA_PASSWORD_WALL_OFF']) {
    assert.doesNotMatch(yaml, new RegExp(`^\\s*- variable: ${retired}\\b`, 'm'), retired);
  }
  const pinned = spawnSync(process.execPath, ['scripts/checks/go-live-flags.mjs'], {
    cwd: path.resolve(__dirname, '../..'),
    encoding: 'utf8',
  });
  assert.equal(pinned.status, 0, pinned.stderr);
});

// Split F3 root hop: the rendered href for a site root has no trailing slash, and following it costs
// exactly one 308 straight to the other site's origin (the e2e hop specs follow the same path in a browser).
test('HR-ROOT the root hop href has no trailing slash', () => {
  assert.equal(crossSiteHref('nos', '/'), '/go/nos');
  assert.equal(crossSiteHref('saoc', '/'), '/go/saoc');
  assert.equal(crossSiteHref('nos', '/tickets'), '/go/nos/tickets');
  assert.equal(crossSiteHref('saoc', '/contact'), '/go/saoc/contact');
});

test('HR-ROOT-FOLLOW a root hop is one 308 to the other site of the same environment, in both directions', async () => {
  const beta = { authorization: CREDS };
  await withEnv(LAUNCHED, async () => {
    const toNos = await followHop(SITE_HOST_LIVE, crossSiteHref('nos', '/'));
    assert.equal(toNos.status, 308);
    assert.equal(toNos.headers.get('location'), `https://${SITE_HOST_NOS}/`);
    const toSaoc = await followHop(SITE_HOST_NOS, crossSiteHref('saoc', '/'));
    assert.equal(toSaoc.status, 308);
    assert.equal(toSaoc.headers.get('location'), `https://${SITE_HOST_LIVE}/`);
  });
  await withEnv({}, async () => {
    const toNos = await followHop(SITE_HOST_BETA, crossSiteHref('nos', '/'), beta);
    assert.equal(toNos.status, 308);
    assert.equal(toNos.headers.get('location'), 'https://beta.nos.saoc.co.za/');
    const toSaoc = await followHop('beta.nos.saoc.co.za', crossSiteHref('saoc', '/'), beta);
    assert.equal(toSaoc.status, 308);
    assert.equal(toSaoc.headers.get('location'), `https://${SITE_HOST_BETA}/`);
  });
});

test('HR-ROOT-ONE-HOP the hop lands on the other origin itself: following it again is not another /go hop', async () => {
  await withEnv(LAUNCHED, async () => {
    const first = await followHop(SITE_HOST_LIVE, crossSiteHref('nos', '/'));
    const target = new URL(first.headers.get('location') ?? '');
    assert.doesNotMatch(target.pathname, /^\/go(\/|$)/);
    assert.equal(target.host, SITE_HOST_NOS);
  });
});

test('HR-GO-UNKNOWN the hop route refuses an unknown host and an unknown target', async () => {
  const stranger = await goGet(get('evil.example', '/go/nos/tickets'));
  assert.equal(stranger.status, 404);
  assert.equal(stranger.headers.get('location'), null);
  await withEnv(LAUNCHED, async () => {
    const wrong = await goGet(get(SITE_HOST_LIVE, '/go/evil/x'));
    assert.equal(wrong.status, 404);
    assert.equal(wrong.headers.get('location'), null);
  });
});

test('HR-DOOR doorRefusesEnvironment is true for every unknown-host vector and false for live, beta and local', () => {
  const unknown = [
    { host: null, forwardedHost: null },
    { host: 'evil.example', forwardedHost: null },
    { host: null, forwardedHost: 'beta.saoc.co.za, saoc.co.za' },
    { host: SITE_HOST_LIVE, forwardedHost: SITE_HOST_BETA },
    { host: SITE_HOST_BETA, forwardedHost: SITE_HOST_LIVE },
    { host: `${SITE_HOST_LIVE}, ${SITE_HOST_BETA}`, forwardedHost: null },
    { host: null, forwardedHost: '' },
  ];
  for (const input of unknown) {
    const { env } = hostContext({ ...input, hostedRuntime: true });
    assert.equal(env, 'unknown', JSON.stringify(input));
    assert.equal(doorRefusesEnvironment(env), true, JSON.stringify(input));
  }
  assert.equal(doorRefusesEnvironment(hostContext({ host: SITE_HOST_LIVE, hostedRuntime: true }).env), false);
  assert.equal(doorRefusesEnvironment(hostContext({ host: SITE_HOST_BETA, hostedRuntime: true }).env), false);
  assert.equal(doorRefusesEnvironment(hostContext({ host: 'localhost:3000', hostedRuntime: false }).env), false);
});
