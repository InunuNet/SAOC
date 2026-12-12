// Live/beta split F3 - independent request-level tests of the REAL `proxy` function in proxy.ts.
// Written by the test author (not the dev). No server, no browser: constructed NextRequest objects
// (method, Host, X-Forwarded-Host, path, query, Authorization) in, status/Location/headers out.
// Run: pnpm exec tsx --test lib/live-beta-split/proxy-requests.test.ts
// Wall credentials are obviously fake values set through process.env inside the test.

import assert from 'node:assert/strict';
import test from 'node:test';

import { NextRequest } from 'next/server';

import { GET as goGet } from '../../app/go/[...path]/route';
import * as goRoute from '../../app/go/[...path]/route';
import { proxy } from '../../proxy';

const SITE_HOST_BETA = 'beta.saoc.co.za';
const SITE_HOST_DEV = 'dev.saoc.co.za';
const SITE_HOST_LIVE = 'saoc.co.za';
const SITE_HOST_NOS = 'nos.saoc.co.za';
const SITE_HOST_WWW = 'www.saoc.co.za';

const USER = 'fake-wall-user-not-a-secret';
const PASSWORD = 'fake-wall-password-not-a-secret';
const b64 = (value: string) => Buffer.from(value).toString('base64');
const CREDS = `Basic ${b64(`${USER}:${PASSWORD}`)}`;

const PLATFORM_HOST = 'saoc-prod-1.europe-west4.run.app';
const HOSTED_HOST = 'saoc-prod--saoc-webapp.europe-west4.hosted.app';
const LIVE_HOSTS = ['saoc.co.za', 'nos.saoc.co.za'] as const;
const BETA_HOSTS = ['beta.saoc.co.za', 'beta.nos.saoc.co.za'] as const;
const PUBLIC_HOSTS = [...LIVE_HOSTS, ...BETA_HOSTS] as const;
const SITE_OF: Record<string, string> = {
  'saoc.co.za': 'saoc',
  'nos.saoc.co.za': 'nos',
  'beta.saoc.co.za': 'saoc',
  'beta.nos.saoc.co.za': 'nos',
};
const EXEMPT = [
  '/api/tickets/itn',
  '/api/tickets/ozow-itn',
  '/api/vendors/stand-payment/payfast-itn',
  '/api/vendors/stand-payment/ozow-itn',
  '/api/revalidate',
  '/api/admin/reconcile-orders',
  '/api/csp-report',
] as const;

type Env = Record<string, string | undefined>;
const ENV_KEYS = ['NODE_ENV', 'SITE_PUBLIC_LAUNCH', 'BETA_BASIC_AUTH_USER', 'BETA_BASIC_AUTH_PASSWORD', 'K_SERVICE', 'SAOC_APP_SECRETS', 'SAOC_PAYMENT_SECRETS'];

async function withEnv<T>(overrides: Env, run: () => Promise<T>): Promise<T> {
  const mutable = process.env as Record<string, string | undefined>;
  const saved = ENV_KEYS.map((key) => [key, mutable[key]] as const);
  for (const key of ENV_KEYS) delete mutable[key];
  const wanted: Env = {
    NODE_ENV: 'production',
    K_SERVICE: 'saoc-prod',
    BETA_BASIC_AUTH_USER: USER,
    BETA_BASIC_AUTH_PASSWORD: PASSWORD,
    ...overrides,
  };
  for (const [key, value] of Object.entries(wanted)) if (value !== undefined) mutable[key] = value;
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete mutable[key];
      else mutable[key] = value;
    }
  }
}

interface Opts {
  host?: string | null; // null = no Host header at all; '' = empty Host
  xfh?: string;
  auth?: string;
  method?: string;
}

// The URL's own host is irrelevant to proxy.ts (it reads headers only); only the path matters.
function req(path: string, opts: Opts = {}): NextRequest {
  const headers: Record<string, string> = {};
  if (opts.host !== null) headers.host = opts.host ?? 'saoc.co.za';
  if (opts.xfh !== undefined) headers['x-forwarded-host'] = opts.xfh;
  if (opts.auth !== undefined) headers.authorization = opts.auth;
  return new NextRequest(`https://internal.invalid${path}`, { method: opts.method ?? 'GET', headers });
}

const noindex = (r: Response) => /noindex/i.test(r.headers.get('x-robots-tag') ?? '');
const location = (r: Response) => r.headers.get('location');
const isRedirect = (r: Response) => r.status >= 300 && r.status < 400;
const LAUNCH = { SITE_PUBLIC_LAUNCH: 'true' };

/**
 * A hop is two steps (74e384b4): the proxy enforces the wall and the unknown-host refusal, then lets a
 * hop through (never answering it, so Next cannot relativise the Location); app/go/[...path]/route.ts
 * sends the 308. This returns the proxy's own answer and, when it passed the hop on, the route's.
 */
async function hopStep(path: string, opts: Opts = {}): Promise<{ proxied: Response; routed: Response | null }> {
  const proxied = await proxy(req(path, opts));
  const passedOn = proxied.headers.get('x-middleware-next') === '1';
  return { proxied, routed: passedOn ? await goGet(req(path, opts)) : null };
}

// ------------------------------------------------------------------ 1. beta wall

test('beta: no credentials, wrong scheme, empty and wrong credentials are all 401 and the browser is never asked for a password', async () => {
  const bad: Array<[string, string | undefined]> = [
    ['none', undefined],
    ['bearer', `Bearer ${b64(`${USER}:${PASSWORD}`)}`],
    ['lowercase scheme', `basic ${b64(`${USER}:${PASSWORD}`)}`],
    ['empty value', ''],
    ['Basic only', 'Basic '],
    ['Basic empty creds', `Basic ${b64(':')}`],
    ['not base64', 'Basic !!!not-base64!!!'],
    ['no colon', `Basic ${b64(USER)}`],
    ['wrong user', `Basic ${b64(`other:${PASSWORD}`)}`],
    ['wrong password', `Basic ${b64(`${USER}:other`)}`],
    ['password prefix', `Basic ${b64(`${USER}:${PASSWORD.slice(0, -1)}`)}`],
    ['password plus suffix', `Basic ${b64(`${USER}:${PASSWORD}x`)}`],
    ['swapped', `Basic ${b64(`${PASSWORD}:${USER}`)}`],
  ];
  for (const flag of [undefined, 'true']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const host of BETA_HOSTS) {
        for (const [label, auth] of bad) {
          const r = await proxy(req('/', { host, auth }));
          assert.equal(r.status, 401, `${host} ${label} launch=${flag}`);
          assert.equal(r.headers.get('www-authenticate'), null, label);
          assert.equal(noindex(r), true, label);
          assert.equal(r.headers.get('cache-control'), 'private, no-store, max-age=0');
          assert.equal(location(r), null);
        }
      }
    });
  }
});

test('beta: right credentials pass on every path class and EVERY response carries noindex', async () => {
  await withEnv(LAUNCH, async () => {
    for (const host of BETA_HOSTS) {
      for (const path of ['/', '/about', '/api/anything', '/admin', '/_next/static/x.js', '/robots.txt', '/go/nos/tickets', '/tickets', '/societies', '/events/x']) {
        const r = await proxy(req(path, { host, auth: CREDS }));
        assert.notEqual(r.status, 401, `${host}${path}`);
        assert.equal(noindex(r), true, `${host}${path} status ${r.status} must carry noindex`);
      }
    }
    // The redirect responses specifically (cross-site redirect, hop, www is live-only).
    const cross = await proxy(req('/societies', { host: 'beta.nos.saoc.co.za', auth: CREDS }));
    assert.equal(isRedirect(cross), true);
    assert.equal(noindex(cross), true);
    const { proxied, routed } = await hopStep('/go/nos/tickets', { host: 'beta.saoc.co.za', auth: CREDS });
    assert.equal(isRedirect(proxied), false, 'the proxy no longer answers a hop itself');
    assert.equal(location(proxied), null);
    assert.equal(noindex(proxied), true, 'the pass-through still carries noindex');
    assert.equal(proxied.headers.get('cache-control'), 'private, no-store, max-age=0', 'and no-store');
    assert.equal(routed?.status, 308);
    assert.equal(location(routed as Response), 'https://beta.nos.saoc.co.za/tickets');
  });
});

test('beta: x-site header and the wall cookie on a pass-through', async () => {
  await withEnv({}, async () => {
    for (const host of BETA_HOSTS) {
      const r = await proxy(req('/', { host, auth: CREDS }));
      assert.equal(r.headers.get('x-site'), SITE_OF[host]);
      assert.match(r.headers.get('set-cookie') ?? '', /saoc_beta_wall=1/);
    }
  });
});

test('fail closed: credential variables unset or empty refuses everyone on beta and walled live', async () => {
  const shapes: Env[] = [
    { BETA_BASIC_AUTH_USER: undefined, BETA_BASIC_AUTH_PASSWORD: undefined },
    { BETA_BASIC_AUTH_USER: USER, BETA_BASIC_AUTH_PASSWORD: undefined },
    { BETA_BASIC_AUTH_USER: undefined, BETA_BASIC_AUTH_PASSWORD: PASSWORD },
    { BETA_BASIC_AUTH_USER: '', BETA_BASIC_AUTH_PASSWORD: '' },
  ];
  const guesses = [undefined, CREDS, `Basic ${b64(':')}`, `Basic ${b64('undefined:undefined')}`, `Basic ${b64(`${USER}:`)}`, `Basic ${b64(`:${PASSWORD}`)}`];
  for (const shape of shapes) {
    for (const flag of [undefined, 'TRUE']) {
      await withEnv({ ...shape, SITE_PUBLIC_LAUNCH: flag }, async () => {
        for (const host of PUBLIC_HOSTS) {
          for (const auth of guesses) {
            const r = await proxy(req('/', { host, auth }));
            assert.equal(r.status, 401, `${host} ${JSON.stringify(shape)} auth=${auth}`);
          }
        }
      });
    }
  }
});

test('credentials bundled in SAOC_APP_SECRETS are honoured (same getSecret path as production)', async () => {
  await withEnv(
    { BETA_BASIC_AUTH_USER: undefined, BETA_BASIC_AUTH_PASSWORD: undefined, SAOC_APP_SECRETS: JSON.stringify({ BETA_BASIC_AUTH_USER: USER, BETA_BASIC_AUTH_PASSWORD: PASSWORD }) },
    async () => {
      assert.equal((await proxy(req('/', { host: 'beta.saoc.co.za', auth: CREDS }))).status, 200);
      assert.equal((await proxy(req('/', { host: 'beta.saoc.co.za' }))).status, 401);
    },
  );
});

// ------------------------------------------------------------------ 2. live flag

test('live: walled exactly as beta unless SITE_PUBLIC_LAUNCH is exactly "true"; open means no noindex', async () => {
  for (const flag of [undefined, '', 'TRUE', 'True', '1', 'true ', ' true', 'yes', 'on', 'false']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const host of LIVE_HOSTS) {
        const none = await proxy(req('/', { host }));
        assert.equal(none.status, 401, `${host} flag=${JSON.stringify(flag)}`);
        assert.match(none.headers.get('www-authenticate') ?? '', /^Basic realm="SAOC Beta"/);
        assert.equal(noindex(none), true);
        const bad = await proxy(req('/', { host, auth: `Basic ${b64(`${USER}:wrong`)}` }));
        assert.equal(bad.status, 401);
        const ok = await proxy(req('/', { host, auth: CREDS }));
        assert.notEqual(ok.status, 401);
        assert.equal(noindex(ok), true, 'walled live carries noindex on a pass too');
        assert.equal(ok.headers.get('x-site'), SITE_OF[host]);
      }
    });
  }
  await withEnv(LAUNCH, async () => {
    for (const host of LIVE_HOSTS) {
      for (const path of ['/', '/about', '/api/x', '/_next/static/x.js', '/tickets']) {
        const r = await proxy(req(path, { host }));
        assert.notEqual(r.status, 401, `${host}${path}`);
        assert.equal(r.headers.get('x-robots-tag'), null, `${host}${path}`);
        assert.equal(r.headers.get('set-cookie'), null, `${host}${path}`);
        assert.equal(r.headers.get('x-site'), SITE_OF[host]);
      }
    }
    // Launch on live never opens beta.
    for (const host of BETA_HOSTS) assert.equal((await proxy(req('/', { host }))).status, 401);
  });
});

// ------------------------------------------------------------------ 3. unknown hosts

const UNKNOWN: Array<[string, Opts]> = [
  ['garbage host', { host: 'evil.example' }],
  ['look-alike suffix', { host: 'saoc.co.za.evil.example' }],
  ['look-alike prefix', { host: 'evilsaoc.co.za' }],
  ['unlisted subdomain', { host: 'old.saoc.co.za' }],
  ['unlisted subdomain 2', { host: 'staging.saoc.co.za' }],
  ['empty Host', { host: '' }],
  ['no Host header', { host: null }],
  ['Host and forwarded disagree (beta vs live)', { host: 'beta.saoc.co.za', xfh: 'saoc.co.za' }],
  ['Host and forwarded disagree (live vs nos)', { host: 'saoc.co.za', xfh: 'nos.saoc.co.za' }],
  ['forwarded list mixes environments', { host: 'saoc.co.za', xfh: 'saoc.co.za, beta.saoc.co.za' }],
  ['comma in Host', { host: 'saoc.co.za, beta.saoc.co.za' }],
  ['empty forwarded entry', { host: 'saoc.co.za', xfh: '' }],
  ['trailing empty forwarded entry', { host: 'saoc.co.za', xfh: 'saoc.co.za,' }],
  ['userinfo', { host: 'saoc.co.za@evil.example' }],
  ['userinfo (listed after @)', { host: 'evil.example@saoc.co.za' }],
  ['path in host', { host: 'saoc.co.za/evil' }],
  ['query in host', { host: 'saoc.co.za?x=1' }],
  ['space in host', { host: 'saoc.co.za evil' }],
  ['empty port', { host: 'saoc.co.za:' }],
  ['non-numeric port', { host: 'saoc.co.za:abc' }],
  ['6-digit port', { host: 'saoc.co.za:123456' }],
  ['double dot', { host: 'saoc..co.za' }],
  ['leading dot', { host: '.saoc.co.za' }],
  ['ipv4 literal', { host: '203.0.113.5' }],
  ['ipv4 literal with port', { host: '203.0.113.5:3002' }],
  ['loopback on hosted runtime', { host: '127.0.0.1' }],
  ['localhost on hosted runtime', { host: 'localhost' }],
  ['dev host on hosted runtime', { host: 'dev.saoc.co.za' }],
  ['ipv6 literal', { host: '[::1]' }],
  ['localhost forwarded behind platform host', { host: PLATFORM_HOST, xfh: 'localhost' }],
  ['platform host alone', { host: PLATFORM_HOST }],
  ['hosted.app host alone', { host: HOSTED_HOST }],
  ['platform + forged unlisted forwarded', { host: PLATFORM_HOST, xfh: 'evil.example' }],
  ['platform + listed then forged', { host: PLATFORM_HOST, xfh: 'saoc.co.za, evil.example' }],
  ['platform + two environments', { host: PLATFORM_HOST, xfh: 'saoc.co.za, beta.saoc.co.za' }],
  ['listed host with credentials but unknown', { host: 'evil.example', auth: CREDS }],
];

test('unknown hosts: 401 on every path, never a redirect, never a pass-through, credentials do not help', async () => {
  const paths = ['/', '/about', '/robots.txt', '/sitemap.xml', '/api/anything', '/api/admin/x', '/_next/static/x.js', '/go', '/go/nos/tickets', '/tickets', '/societies', '/admin', '/studio', '/og', '/favicon.ico', '/x.css'];
  for (const flag of [undefined, 'true']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const [label, base] of UNKNOWN) {
        for (const path of paths) {
          for (const auth of [base.auth, CREDS]) {
            const r = await proxy(req(path, { ...base, auth }));
            assert.equal(r.status, 401, `${label} ${path} launch=${flag} auth=${auth ? 'creds' : 'none'}`);
            assert.equal(location(r), null, `${label} ${path}`);
            assert.equal(noindex(r), true);
            assert.equal(r.headers.get('x-site'), null, 'unknown host never advertises a site');
          }
        }
      }
    });
  }
});

// After the review fix the exempt paths are host-narrowed (proxy.ts exemptHostAllowed): every host
// name presented (Host plus each forwarded entry) must be well formed and a table host or platform
// name. Only the "unknown" rows whose names are ALL well-formed table hosts (a Host/forwarded
// disagreement between table hosts) still pass; they stay unknown for routing (no x-site, noindex).
// Every other unknown row is 401. Detailed 401/200 matrices live in review-fixes.test.ts.
const EXEMPT_STILL_PASSES_WHEN_UNKNOWN = new Set([
  'Host and forwarded disagree (beta vs live)',
  'Host and forwarded disagree (live vs nos)',
  'forwarded list mixes environments',
  // Platform names (*.run.app, *.hosted.app) are what providers' proxies and Cloud Scheduler present.
  'platform host alone',
  'hosted.app host alone',
  'platform + two environments',
]);

test('unknown host on the six exempt paths: 401 unless every name is a table host (then pass, no x-site, noindex)', async () => {
  await withEnv(LAUNCH, async () => {
    for (const [label, base] of UNKNOWN) {
      for (const path of EXEMPT) {
        const r = await proxy(req(path, { ...base, method: 'POST' }));
        if (EXEMPT_STILL_PASSES_WHEN_UNKNOWN.has(label)) {
          assert.equal(r.status, 200, `${label} ${path}`);
          assert.equal(isRedirect(r), false);
          assert.equal(r.headers.get('x-site'), null);
          assert.equal(noindex(r), true, `${label} ${path} unknown policy is noindex`);
        } else {
          assert.equal(r.status, 401, `${label} ${path}`);
        }
      }
    }
  });
});

// ------------------------------------------------------------------ 4. exempt paths

test('the six exempt paths pass without credentials on every known host and platform+forwarded', async () => {
  for (const flag of [undefined, 'true']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const path of EXEMPT) {
        for (const host of PUBLIC_HOSTS) {
          const r = await proxy(req(path, { host, method: 'POST' }));
          assert.equal(r.status, 200, `${host}${path} launch=${flag}`);
          assert.equal(isRedirect(r), false);
        }
        const viaPlatform = await proxy(req(path, { host: PLATFORM_HOST, xfh: 'beta.nos.saoc.co.za', method: 'POST' }));
        assert.equal(viaPlatform.status, 200);
        // On a beta host the pass still carries noindex.
        const beta = await proxy(req(path, { host: 'beta.saoc.co.za', method: 'POST' }));
        assert.equal(noindex(beta), true);
        const www = await proxy(req(path, { host: 'www.saoc.co.za', method: 'POST' }));
        assert.equal(www.status, 200, 'webhook on www is not redirected (a 308 would turn a POST webhook into a miss)');
      }
    });
  }
});

test('ONLY the exact six paths are exempt: suffix, prefix, slash, encoding, case, dot segments, doubled slash are walled', async () => {
  const near = [
    '/api/tickets/itn/x', '/api/tickets/itnx', '/api/tickets/itn-evil', '/api/tickets/itn/',
    '/api/tickets/itn//', '/api/tickets/itn%2F', '/api/tickets%2Fitn', '/api%2Ftickets/itn',
    '/api/tickets/itn%2Fx', '/api/tickets/%69tn', '/api/tickets/itn%00', '/api/tickets/itn%20',
    '/API/TICKETS/ITN', '/api/Tickets/itn', '/api/tickets/ITN', '/api/Revalidate',
    '/api/revalidate/', '/api/revalidate/x', '/api/revalidatex', '/api/revalidate.json',
    '/api//revalidate', '//api/revalidate', '/api/tickets//itn', '/api/./revalidate/x',
    '/api/revalidate/.', '/api/revalidate/..', '/api/revalidate/../admin/x',
    '/api/admin/reconcile-orders/x', '/api/admin/reconcile-orders/', '/api/admin/reconcile',
    '/api/vendors/stand-payment/ozow-itn/x', '/api/vendors/stand-payment/ozow-itn/',
    '/api/vendors/stand-payment/ozow-itn%2Fx', '/api/vendors/stand-payment', '/api/tickets',
    '/api/tickets/ozow-itn/x', '/api/tickets/ozow-itnx', '/api/tickets/ozow-itn/',
  ];
  await withEnv({}, async () => {
    for (const host of [...PUBLIC_HOSTS, 'www.saoc.co.za']) {
      for (const path of near) {
        const r = await proxy(req(path, { host, method: 'POST' }));
        // www on live is redirected before the wall (308); everything else must be 401.
        if (host === 'www.saoc.co.za') {
          assert.equal(r.status, 308, `${host}${path}`);
          continue;
        }
        assert.equal(r.status, 401, `${host}${path} must be walled (got ${r.status})`);
      }
    }
  });
});

test('the exempt set is method-agnostic by design: GET on an exempt path also passes (documented)', async () => {
  await withEnv({}, async () => {
    for (const path of EXEMPT) assert.equal((await proxy(req(path, { host: 'beta.saoc.co.za' }))).status, 200, path);
  });
});

// ------------------------------------------------------------------ 5. www

test('www.saoc.co.za: 308 to the apex with path and query preserved, before the wall, in any wall state', async () => {
  for (const flag of [undefined, 'true']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const [path, expected] of [
        ['/', `https://${SITE_HOST_LIVE}/`],
        ['/about?x=1', `https://${SITE_HOST_LIVE}/about?x=1`],
        ['/events/a-b?x=1&y=%20z#frag', `https://${SITE_HOST_LIVE}/events/a-b?x=1&y=%20z`],
        ['/tickets?next=//evil.com', `https://${SITE_HOST_LIVE}/tickets?next=//evil.com`],
        ['/go/nos/tickets', `https://${SITE_HOST_LIVE}/go/nos/tickets`],
      ] as const) {
        const r = await proxy(req(path, { host: 'www.saoc.co.za' }));
        assert.equal(r.status, 308, path);
        assert.equal(location(r), expected);
        const viaPlatform = await proxy(req(path, { host: PLATFORM_HOST, xfh: 'www.saoc.co.za' }));
        assert.equal(viaPlatform.status, 308);
        assert.equal(location(viaPlatform), expected);
        const upper = await proxy(req(path, { host: 'WWW.SAOC.CO.ZA:443' }));
        assert.equal(location(upper), expected);
      }
      // No credentials sent and none needed for the redirect itself.
      assert.equal((await proxy(req('/about', { host: 'www.saoc.co.za' }))).status, 308);
    });
  }
});

test('www: path tricks never produce a Location on another host', async () => {
  await withEnv({}, async () => {
    for (const path of ['//evil.com', '//evil.com/x', '/\\evil.com', '/%2F%2Fevil.com', '/%5Cevil.com', '///evil.com', '/\\/evil.com', '/..//evil.com', '//evil.com@saoc.co.za', '/@evil.com', '/.evil.com', '/%2e%2e//evil.com']) {
      for (const host of ['www.saoc.co.za', 'saoc.co.za', 'nos.saoc.co.za', 'beta.saoc.co.za', 'beta.nos.saoc.co.za']) {
        const r = await proxy(req(path, { host, auth: CREDS }));
        const loc = location(r);
        if (loc === null) continue;
        const url = new URL(loc, `https://${host}`);
        assert.ok(PUBLIC_HOSTS.includes(url.host as (typeof PUBLIC_HOSTS)[number]), `${host}${path} -> ${loc}`);
        assert.equal(url.protocol, 'https:');
        assert.equal(url.username, '');
      }
    }
  });
});

test('www on a disagreeing or beta context is not redirected to the live apex', async () => {
  await withEnv({}, async () => {
    // www plus a beta host: unknown -> 401, never a live redirect.
    const r = await proxy(req('/about', { host: 'www.saoc.co.za', xfh: 'beta.saoc.co.za' }));
    assert.equal(r.status, 401);
    assert.equal(location(r), null);
  });
});

// ------------------------------------------------------------------ 6. cross-site hops

test('SAOC-only paths on a show host redirect to the SAME environment SAOC origin', async () => {
  await withEnv({}, async () => {
    for (const [host, origin] of [['beta.nos.saoc.co.za', `https://${SITE_HOST_BETA}`], ['nos.saoc.co.za', `https://${SITE_HOST_LIVE}`]] as const) {
      for (const path of ['/societies', '/societies/abc', '/judging', '/members', '/events', '/events/x?y=1', '/constitution']) {
        const r = await proxy(req(path, { host, auth: CREDS }));
        assert.equal(r.status, 308, `${host}${path}`);
        const loc = location(r) ?? '';
        assert.ok(loc.startsWith(`${origin}/`), `${host}${path} -> ${loc}`);
      }
    }
  });
});

test('a SHOW path on a SAOC host redirects to the same environment show origin, never across', async () => {
  await withEnv({}, async () => {
    for (const [host, origin] of [['beta.saoc.co.za', 'https://beta.nos.saoc.co.za'], ['saoc.co.za', `https://${SITE_HOST_NOS}`]] as const) {
      for (const path of ['/national-show', '/national-show/tickets?x=1', '/tickets', '/tickets/buy', '/vsp', '/faq', '/plant-entry']) {
        const r = await proxy(req(path, { host, auth: CREDS }));
        assert.equal(r.status, 308, `${host}${path}`);
        const loc = location(r) ?? '';
        assert.ok(loc.startsWith(`${origin}/`), `${host}${path} -> ${loc}`);
        assert.ok(!loc.includes('//beta.') || origin.includes('beta'), 'env does not change');
      }
    }
  });
});

// Carries the behaviour the static gate's mobile-qa A3 cannot prove (that gate installs nothing).
test('show paths on a SAOC host: 308 to the same-environment show origin with path and query kept', async () => {
  await withEnv({}, async () => {
    const query = '?ref=check&b=two';
    for (const [host, origin] of [['beta.saoc.co.za', 'https://beta.nos.saoc.co.za'], ['saoc.co.za', `https://${SITE_HOST_NOS}`]] as const) {
      for (const path of ['/faq', '/plant-entry', '/tickets']) {
        const r = await proxy(req(`${path}${query}`, { host, auth: CREDS }));
        assert.equal(r.status, 308, `${host}${path}`);
        assert.equal(location(r), `${origin}${path}${query}`, `${host}${path}`);
        const spoofed = await proxy(req(`${path}${query}`, { host, auth: CREDS, xfh: 'evil.example' }));
        assert.ok(!(location(spoofed) ?? '').includes('evil.example'), `${host}${path} never follows a forwarded host`);
      }
      const own = await proxy(req('/about', { host, auth: CREDS }));
      assert.ok(own.status < 300 || own.status >= 400, `${host}/about is not handed to the show`);
    }
  });
});

test('/go hops: only the two listed destinations, same-environment origin, never from request values', async () => {
  await withEnv({}, async () => {
    const ok: Array<[string, string, string]> = [
      ['beta.saoc.co.za', '/go/nos/tickets?a=1', 'https://beta.nos.saoc.co.za/tickets?a=1'],
      ['beta.nos.saoc.co.za', '/go/saoc/about', `https://${SITE_HOST_BETA}/about`],
      ['beta.saoc.co.za', '/go/saoc', `https://${SITE_HOST_BETA}/`],
      ['beta.saoc.co.za', '/go/nos', 'https://beta.nos.saoc.co.za/'],
    ];
    for (const [host, path, expected] of ok) {
      const { proxied, routed } = await hopStep(path, { host, auth: CREDS });
      assert.equal(isRedirect(proxied), false, `${host}${path}: the proxy passes the hop on`);
      assert.equal(routed?.status, 308, path);
      assert.equal(location(routed as Response), expected);
      // Exactly one redirect: the target is the other origin itself, not another /go hop.
      assert.doesNotMatch(new URL(expected).pathname, /^\/go(\/|$)/);
    }
    // Live hops run without credentials after launch.
    await withEnv(LAUNCH, async () => {
      const r = await hopStep('/go/nos/tickets', { host: 'saoc.co.za' });
      assert.equal(location(r.routed as Response), `https://${SITE_HOST_NOS}/tickets`);
      const s = await hopStep('/go/saoc/about', { host: 'nos.saoc.co.za' });
      assert.equal(location(s.routed as Response), `https://${SITE_HOST_LIVE}/about`);
    });
  });
});

test('/go: absolute URLs, schemes and look-alike destinations are refused (never an external Location)', async () => {
  await withEnv({}, async () => {
    const attacks = [
      '/go/https://evil.com', '/go/https:/evil.com', '/go//evil.com', '/go/evil', '/go/evil/x',
      '/go/nosx/tickets', '/go/nos@evil.com', '/go/nos.evil.com', '/go/NOS/tickets', '/go/%6eos/tickets',
      '/go/javascript:alert(1)', '/go/nos:evil.com', '/go/', '/go', '/go/saoc.evil.com',
      '/go/nos//evil.com', '/go/nos/\\evil.com', '/go/nos/%5Cevil.com', '/go/nos/%2F%2Fevil.com', '/go/nos/https://evil.com',
      '/go/nos/https:/evil.com', '/go/nos/@evil.com', '/go/nos/..//evil.com', '/go/nos/..%2F..%2F', '/go/nos/%2e%2e/%2e%2e/evil.com',
      '/go/nos///evil.com/x', '/go/nos/%0d%0aLocation:%20https://evil.com', '/go/nos/%0d%0a',
      '/go/nos?to=https://evil.com', '/go/nos/x?next=https://evil.com', '/go/nos?next=//evil.com',
    ];
    const allowed = new Set(['beta.saoc.co.za', 'beta.nos.saoc.co.za']);
    let redirected = 0;
    for (const host of ['beta.saoc.co.za', 'beta.nos.saoc.co.za']) {
      for (const path of attacks) {
        const { routed } = await hopStep(path, { host, auth: CREDS });
        const loc = routed === null ? null : location(routed);
        if (loc === null) continue;
        redirected += 1;
        const url = new URL(loc);
        assert.ok(allowed.has(url.host), `${host}${path} -> ${loc}`);
        assert.equal(url.protocol, 'https:');
        assert.equal(url.username + url.password, '', `${host}${path} carries no userinfo: ${loc}`);
        // The target origin is the table's, so everything the request carried sits after the first single slash.
        assert.ok(/^https:\/\/beta(\.nos)?\.saoc\.co\.za\//.test(loc), `${host}${path} -> ${loc}`);
        assert.doesNotMatch(loc, /[\r\n]/);
      }
    }
    // Not vacuous: hops that are real still redirect, so the loop above really inspected Locations.
    assert.ok(redirected >= 10, `only ${redirected} attack paths reached a Location`);
    // Specific: a non-listed destination is not a hop at all.
    const { routed } = await hopStep('/go/https://evil.com', { host: 'beta.saoc.co.za', auth: CREDS });
    assert.ok(routed !== null, 'the proxy passes /go/* on; the route decides');
    assert.equal(routed.status, 404);
    assert.equal(location(routed), null);
  });
});

test('/go route: only GET is exported (every other method is the framework\'s 405), an unknown target is 404', async () => {
  assert.deepEqual(Object.keys(goRoute).filter((k) => /^[A-Z]+$/.test(k)).sort(), ['GET']);
  await withEnv({}, async () => {
    for (const path of ['/go/evil', '/go/nosx/x', '/go/', '/go']) {
      const r = await goGet(req(path, { host: 'beta.saoc.co.za', auth: CREDS }));
      assert.equal(r.status, 404, path);
      assert.equal(location(r), null, path);
    }
    // An unknown host never reaches a Location from the route either.
    for (const o of [{ host: 'evil.example' }, { host: null }, { host: 'saoc.co.za', xfh: 'beta.saoc.co.za' }, { host: 'beta.saoc.co.za, saoc.co.za' }] satisfies Opts[]) {
      const r = await goGet(req('/go/nos/tickets', o));
      assert.equal(r.status, 404, JSON.stringify(o));
      assert.equal(location(r), null, JSON.stringify(o));
    }
  });
});

test('/go route: the Location never follows a forwarded host or any query value', async () => {
  await withEnv(LAUNCH, async () => {
    const r = await goGet(req('/go/nos/tickets?host=evil.example&next=https://evil.example', { host: 'saoc.co.za', xfh: 'saoc.co.za' }));
    assert.equal(r.status, 308);
    assert.equal(location(r), `https://${SITE_HOST_NOS}/tickets?host=evil.example&next=https://evil.example`);
    assert.equal(new URL(location(r) as string).host, SITE_HOST_NOS);
  });
});

test('/go on a wall: no credentials gives 401, not a redirect (the hop runs after the wall)', async () => {
  await withEnv({}, async () => {
    for (const host of [...BETA_HOSTS, ...LIVE_HOSTS]) {
      const { proxied, routed } = await hopStep('/go/nos/tickets', { host });
      assert.equal(proxied.status, 401, host);
      assert.equal(location(proxied), null);
      assert.equal(routed, null, `${host}: the route is never reached behind the wall`);
    }
    // An unknown host is refused by the proxy as well, and the route is not reached.
    for (const opts of [{ host: 'evil.example' }, { host: 'saoc.co.za', xfh: 'beta.saoc.co.za' }] satisfies Opts[]) {
      const { proxied, routed } = await hopStep('/go/nos/tickets', { ...opts, auth: CREDS });
      assert.equal(proxied.status, 401, JSON.stringify(opts));
      assert.equal(routed, null);
    }
  });
});

test('hop from a beta host is never delivered to a live origin and vice versa (matrix)', async () => {
  await withEnv(LAUNCH, async () => {
    for (const host of PUBLIC_HOSTS) {
      for (const target of ['nos', 'saoc']) {
        const { routed } = await hopStep(`/go/${target}/x`, { host, auth: CREDS });
        assert.equal(routed?.status, 308, `${host} ${target}`);
        const loc = new URL(location(routed as Response) ?? 'https://missing.invalid/');
        const beta = host.startsWith('beta');
        assert.equal(loc.host.startsWith('beta'), beta, `${host} -> ${loc.host}`);
      }
    }
  });
});

test('/about on a show host: not on the SAOC-only list, so it is rendered as a show page and not redirected (golden HR14 says 308 to /about, spec list says no)', async () => {
  await withEnv({}, async () => {
    const r = await proxy(req('/about', { host: 'beta.nos.saoc.co.za', auth: CREDS }));
    assert.equal(r.status, 200);
    assert.match(r.headers.get('x-middleware-rewrite') ?? '', /\/national-show\/about$/);
  });
});

// ------------------------------------------------------------------ 7. platform host

test('platform Host plus a public forwarded host resolves to that environment', async () => {
  await withEnv(LAUNCH, async () => {
    for (const platform of [PLATFORM_HOST, HOSTED_HOST]) {
      for (const xfh of PUBLIC_HOSTS) {
        const beta = xfh.startsWith('beta');
        const r = await proxy(req('/', { host: platform, xfh, auth: beta ? CREDS : undefined }));
        assert.equal(r.status, 200, `${platform} + ${xfh}`);
        assert.equal(r.headers.get('x-site'), SITE_OF[xfh]);
        assert.equal(noindex(r), beta, `${xfh} noindex only on beta`);
        if (beta) {
          const noCreds = await proxy(req('/', { host: platform, xfh }));
          assert.equal(noCreds.status, 401);
        }
      }
    }
  });
});

test('platform Host: no forwarded host, or a forged one, is unknown (401) even with credentials', async () => {
  await withEnv(LAUNCH, async () => {
    for (const platform of [PLATFORM_HOST, HOSTED_HOST]) {
      for (const xfh of [undefined, 'evil.example', 'saoc.co.za.evil.example', 'old.saoc.co.za', '', ',', 'saoc.co.za@evil.example']) {
        const r = await proxy(req('/', { host: platform, xfh, auth: CREDS }));
        assert.equal(r.status, 401, `${platform} xfh=${JSON.stringify(xfh)}`);
      }
    }
  });
});

test('a look-alike platform suffix is not a platform name (abstain needs the dot-separated suffix)', async () => {
  await withEnv(LAUNCH, async () => {
    for (const host of ['evilrun.app', 'run.app', 'hosted.app', 'saoc.run.app.evil.example']) {
      const r = await proxy(req('/', { host, xfh: 'saoc.co.za' }));
      assert.equal(r.status, 401, host);
    }
  });
});

// ------------------------------------------------------------------ local development

test('local development (K_SERVICE unset): localhost and nos.localhost classify, a LAN IP is unknown 401 (dev ruling)', async () => {
  await withEnv({ K_SERVICE: undefined, NODE_ENV: 'development' }, async () => {
    const a = await proxy(req('/', { host: 'localhost:3002' }));
    assert.equal(a.status, 200);
    assert.equal(a.headers.get('x-site'), 'saoc');
    const b = await proxy(req('/', { host: 'nos.localhost:3002' }));
    assert.equal(b.headers.get('x-site'), 'nos');
    const lan = await proxy(req('/', { host: '192.168.1.20:3002' }));
    assert.equal(lan.status, 401, 'a phone on the LAN reaching the dev server is now refused');
  });
});

test('the local table never classifies on the hosted runtime (K_SERVICE set)', async () => {
  await withEnv({}, async () => {
    for (const host of ['localhost', '127.0.0.1', 'dev.saoc.co.za', 'nos.localhost']) {
      assert.equal((await proxy(req('/', { host, auth: CREDS }))).status, 401, host);
    }
  });
});

// A dev server can carry K_SERVICE from a local env file; withEnv sets K_SERVICE by default, so
// these four cases model exactly that: hosted-looking env, differing only in NODE_ENV and host.
test('dev wall bypass: development + local dev hosts skip the wall (K_SERVICE set, no credentials)', async () => {
  await withEnv({ NODE_ENV: 'development' }, async () => {
    for (const host of ['localhost:3002', '127.0.0.1:3002', 'dev.saoc.co.za', 'nos.localhost:3002']) {
      const r = await proxy(req('/', { host }));
      assert.equal(r.status, 200, host);
      assert.equal(r.headers.get('www-authenticate'), null, host);
    }
  });
});

test('dev wall bypass: development + beta.saoc.co.za (or a LAN IP) keeps the wall', async () => {
  await withEnv({ NODE_ENV: 'development' }, async () => {
    for (const host of ['beta.saoc.co.za', 'beta.nos.saoc.co.za', '192.168.1.20:3002']) {
      const r = await proxy(req('/', { host }));
      assert.equal(r.status, 401, host);
      // Beta hosts answer without a challenge; a host outside the table keeps the Basic challenge.
      const challenge = r.headers.get('www-authenticate') ?? '';
      if (host.startsWith('beta.')) assert.equal(challenge, '', host);
      else assert.match(challenge, /^Basic realm="SAOC Beta"/, host);
    }
  });
});

test('dev wall bypass: production + localhost keeps the wall', async () => {
  await withEnv({ NODE_ENV: 'production' }, async () => {
    assert.equal((await proxy(req('/', { host: 'localhost:3002' }))).status, 401);
  });
});

test('dev wall bypass: /go/nos/tickets on localhost hops to nos.localhost in development + K_SERVICE', async () => {
  await withEnv({ NODE_ENV: 'development' }, async () => {
    const { proxied, routed } = await hopStep('/go/nos/tickets', { host: 'localhost:3002' });
    assert.equal(proxied.status, 200);
    assert.ok(routed, 'the proxy passes the hop on');
    assert.equal(routed.status, 308);
    assert.equal(location(routed), 'http://nos.localhost:3002/tickets');
  });
  await withEnv({ NODE_ENV: 'production' }, async () => {
    const { proxied, routed } = await hopStep('/go/nos/tickets', { host: 'localhost:3002' });
    assert.equal(proxied.status, 401);
    assert.equal(routed, null);
  });
});

test('dev wall bypass: production + dev.saoc.co.za keeps the wall; so does test', async () => {
  await withEnv({ NODE_ENV: 'production' }, async () => {
    assert.equal((await proxy(req('/', { host: 'dev.saoc.co.za' }))).status, 401);
  });
  await withEnv({ NODE_ENV: 'test' }, async () => {
    assert.equal((await proxy(req('/', { host: 'dev.saoc.co.za' }))).status, 401);
  });
});

// ------------------------------------------------------------------ admin origins

test('admin guard in production: only the request\'s own environment origins pass; every look-alike is 403', async () => {
  const { isSameSiteAdminRequest } = await import('../admin-request-guard');
  const post = (host: string, headers: Record<string, string>, method = 'POST') =>
    new Request(`https://${host}/api/admin/x`, { method, headers: { host, ...headers } });
  const envs = [
    { hosts: ['saoc.co.za', 'nos.saoc.co.za'], own: [`https://${SITE_HOST_LIVE}`, `https://${SITE_HOST_NOS}`], other: [`https://${SITE_HOST_BETA}`, 'https://beta.nos.saoc.co.za'] },
    { hosts: ['beta.saoc.co.za', 'beta.nos.saoc.co.za'], own: [`https://${SITE_HOST_BETA}`, 'https://beta.nos.saoc.co.za'], other: [`https://${SITE_HOST_LIVE}`, `https://${SITE_HOST_NOS}`] },
  ];
  const lookAlikes = [
    'https://old.saoc.co.za', `https://${SITE_HOST_WWW}`, `http://${SITE_HOST_LIVE}`, `http://${SITE_HOST_BETA}`,
    `https://${SITE_HOST_BETA}.evil.example`, 'https://evil.example', `https://${SITE_HOST_LIVE}:8443`,
    `https://${SITE_HOST_BETA}/`, `https://${SITE_HOST_LIVE}@evil.example`, 'null', '', 'https://xbeta.saoc.co.za',
    'http://localhost:3002', `https://${SITE_HOST_DEV}`,
  ];
  await withEnv({}, async () => {
    for (const env of envs) {
      for (const host of env.hosts) {
        for (const origin of env.own) assert.equal(isSameSiteAdminRequest(post(host, { origin })), true, `${host} <- ${origin}`);
        assert.equal(isSameSiteAdminRequest(post(host, { origin: env.own[0].toUpperCase() })), true, 'origin case-insensitive');
        for (const origin of [...env.other, ...lookAlikes]) {
          assert.equal(isSameSiteAdminRequest(post(host, { origin })), false, `${host} <- ${JSON.stringify(origin)} must be refused in production`);
        }
        // Sec-Fetch-Site wins when present.
        assert.equal(isSameSiteAdminRequest(post(host, { 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' })), true);
        for (const fetchSite of ['same-site', 'cross-site', 'none', '']) {
          assert.equal(isSameSiteAdminRequest(post(host, { 'sec-fetch-site': fetchSite, origin: env.own[0] })), false, fetchSite);
        }
        // Safe methods are never guarded.
        assert.equal(isSameSiteAdminRequest(post(host, { origin: 'https://evil.example' }, 'GET')), true);
      }
    }
    // An unknown host allows no origin.
    assert.equal(isSameSiteAdminRequest(post('evil.example', { origin: `https://${SITE_HOST_LIVE}` })), false);
  });
});
