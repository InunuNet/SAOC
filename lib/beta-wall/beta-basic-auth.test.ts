// Unit tests for contracts/checks/_lib/beta-basic-auth.mjs: which hosts may receive the beta Basic
// credentials, the refusal of any other host, the sign-in-card guard, and the proof that a beta
// host never redirects off the beta hosts (Playwright resends the header on a redirect hop).
// No browser, no server, no network: a fake context and route, and the real `proxy` function.
// Every credential here is an obviously fake value.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { NextRequest } from 'next/server';

import { GET as goGet } from '../../app/go/[...path]/route';
import {
  BETA_HOSTNAMES,
  BETA_SIGN_IN_INTRO,
  assertNotBetaSignInCard,
  basicAuthHeader,
  isBasicAuthHost,
  isCredentialFreePath,
  applyBetaBasicAuth,
} from '../../contracts/checks/_lib/beta-basic-auth.mjs';
import nextConfig from '../../next.config';
import { proxy } from '../../proxy';
import { SAOC_ONLY_EXACT, SAOC_ONLY_PREFIXES, SHOW_PREFIXES } from '../site-routes';

const USER = 'fake-wall-user-not-a-secret';
const PASSWORD = 'fake-wall-password-not-a-secret';
const HEADER = basicAuthHeader(USER, PASSWORD);
const BROWSER_HEADERS = { accept: 'text/html', 'user-agent': 'fake-browser' };
// Site hosts are spelled without a scheme and joined here, like the other proxy tests: lib/ holds
// no literal site origin (contracts/checks/audit-fixes-2026-10-25/check-no-hardcoded-origins.mjs).
const https = (hostAndPath: string) => `https://${hostAndPath}`;
const http = (hostAndPath: string) => `http://${hostAndPath}`;

interface ContinueOptions {
  headers?: Record<string, string>;
}
interface FakeRoute {
  request: () => { url: () => string; headers: () => Record<string, string> };
  continue: (options?: ContinueOptions) => Promise<void>;
}
type RouteHandler = (route: FakeRoute) => Promise<void>;

class FakeContext {
  routeCalls = 0;
  private handler: RouteHandler | null = null;

  async route(_pattern: string, handler: RouteHandler): Promise<void> {
    this.routeCalls += 1;
    this.handler = handler;
  }

  /** The headers the browser would send for `url`; undefined when the request went on untouched. */
  async headersSentTo(url: string): Promise<Record<string, string> | undefined> {
    if (this.handler === null) throw new Error('no route installed');
    let continued = false;
    let sent: Record<string, string> | undefined;
    await this.handler({
      request: () => ({ url: () => url, headers: () => ({ ...BROWSER_HEADERS }) }),
      continue: async (options) => {
        continued = true;
        sent = options?.headers;
      },
    });
    assert.equal(continued, true, `the request to ${url} was never continued`);
    return sent;
  }
}

async function installed(extraHosts: string[] = []): Promise<FakeContext> {
  const context = new FakeContext();
  assert.equal(await applyBetaBasicAuth(context, USER, PASSWORD, extraHosts), true);
  return context;
}

test('only the two beta hosts and loopback may ever receive the credentials', () => {
  const allowed = [
    'beta.saoc.co.za',
    'beta.nos.saoc.co.za',
    'localhost',
    '127.0.0.1',
    '::1',
    '[::1]',
    'nos.localhost',
    'saoc.nos.localhost',
  ];
  const refused = [
    'saoc.co.za',
    'nos.saoc.co.za',
    'www.saoc.co.za',
    'dev.saoc.co.za',
    'SAOC.CO.ZA',
    'saoc.co.za.',
    'BETA.SAOC.CO.ZA',
    'beta.saoc.co.za.',
    'LOCALHOST',
    'localhost.',
    'xbeta.saoc.co.za',
    'beta.saoc.co.za.evil.com',
    'evil.com/beta.saoc.co.za',
    'localhost.evil.com',
    'evil-localhost',
    'evil.com/x.localhost',
    'evil.com#.localhost',
    '.localhost',
    '127.0.0.2',
    '0.0.0.0',
    '::2',
    ' localhost',
    '',
  ];
  for (const host of allowed) assert.equal(isBasicAuthHost(host), true, host);
  for (const host of refused) assert.equal(isBasicAuthHost(host), false, JSON.stringify(host));
});

test('an extra host off the allowlist throws before any route is installed', async () => {
  for (const extraHosts of [['saoc.co.za'], ['nos.saoc.co.za'], ['localhost', 'www.saoc.co.za'], ['']]) {
    const context = new FakeContext();
    await assert.rejects(
      applyBetaBasicAuth(context, USER, PASSWORD, extraHosts),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /refusing to send the beta Basic credentials/);
        assert.equal(error.message.includes(PASSWORD), false);
        assert.equal(error.message.includes(HEADER), false);
        return true;
      },
      JSON.stringify(extraHosts),
    );
    assert.equal(context.routeCalls, 0, JSON.stringify(extraHosts));
  }
});

test('extraHosts must be an array, so a bare host name is not read letter by letter', async () => {
  const context = new FakeContext();
  // @ts-expect-error The callers are untyped .mjs scripts, so the runtime check is what counts.
  await assert.rejects(applyBetaBasicAuth(context, USER, PASSWORD, 'localhost'), TypeError);
  assert.equal(context.routeCalls, 0);
});

test('without both credentials nothing is installed and nothing can be sent', async () => {
  for (const [user, password] of [['', ''], [USER, ''], ['', PASSWORD]]) {
    const context = new FakeContext();
    assert.equal(await applyBetaBasicAuth(context, user, password, ['saoc.co.za']), false);
    assert.equal(context.routeCalls, 0);
  }
});

test('the header goes to beta and named loopback hosts only, and keeps the browser headers', async () => {
  const context = await installed(['localhost', '::1', 'nos.localhost']);
  const carries = [
    https('beta.saoc.co.za/'),
    https('beta.nos.saoc.co.za/national-show?x=1'),
    'https://BETA.SAOC.CO.ZA/about',
    'http://localhost:3002/',
    'http://[::1]:3002/',
    'http://nos.localhost:3002/tickets',
  ];
  for (const url of carries) {
    assert.deepEqual(await context.headersSentTo(url), { ...BROWSER_HEADERS, authorization: HEADER }, url);
  }
  const untouched = [
    https('saoc.co.za/'),
    https('nos.saoc.co.za/national-show'),
    https('www.saoc.co.za/'),
    'https://fonts.googleapis.com/css2',
    https('beta.saoc.co.za.evil.com/'),
    'https://evil.com/?beta.saoc.co.za',
    'https://evil.com/#@beta.saoc.co.za',
    https('beta.saoc.co.za@evil.com/'),
    https('beta.saoc.co.za./about'),
    'http://127.0.0.1:3002/',
    'http://saoc.localhost:3002/',
    'data:text/html,hello',
  ];
  for (const url of untouched) assert.equal(await context.headersSentTo(url), undefined, url);
});

test('a loopback host the caller did not name gets nothing', async () => {
  const context = await installed();
  assert.equal(await context.headersSentTo('http://localhost:3002/'), undefined);
  assert.notEqual(await context.headersSentTo(https('beta.saoc.co.za/')), undefined);
});

test('a beta host over plain http gets nothing, so the secret never travels in clear text', async () => {
  const context = await installed(['localhost']);
  assert.equal(await context.headersSentTo(http('beta.saoc.co.za/')), undefined);
  assert.equal(await context.headersSentTo(http('beta.nos.saoc.co.za/tickets')), undefined);
});

test('assertNotBetaSignInCard throws on the sign-in card and resolves on a real page', async () => {
  const card = { content: async () => `<main><h1>Sign in</h1><p>${BETA_SIGN_IN_INTRO}</p></main>` };
  const real = { content: async () => '<main><h1>Tickets</h1><p>Weekend pass</p></main>' };
  await assert.rejects(assertNotBetaSignInCard(card), /sign-in card was served/);
  await assertNotBetaSignInCard(real);
});

// ---- A beta host never redirects off the beta hosts -------------------------------------------
// Playwright resends the header on a redirect hop without asking the route handler, so the
// allowlist only holds if no response from a beta host points anywhere else.

const WALL_ENV_KEYS = ['NODE_ENV', 'K_SERVICE', 'SITE_PUBLIC_LAUNCH', 'BETA_BASIC_AUTH_USER', 'BETA_BASIC_AUTH_PASSWORD', 'SAOC_APP_SECRETS'];
const HOSTED_BETA_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  K_SERVICE: 'saoc-prod',
  SITE_PUBLIC_LAUNCH: 'true',
  BETA_BASIC_AUTH_USER: USER,
  BETA_BASIC_AUTH_PASSWORD: PASSWORD,
};
// The renamed entry page's old URLs are spelled in proxy.ts only (contracts/plant-entry-rename.yaml
// A1): the redirect test below reads them from there through wallPathCorpus().
const RETIRED_PATHS = [
  '/exhibitors',
  '/national-show/exhibitors',
  '/sa-exhibitors',
  '/national-show/international-guests',
  '/constitution',
];
const HOP_PATHS = ['/go/saoc', '/go/nos', '/go/saoc/about', '/go/nos/tickets'];
const REDIRECT_PROBE_PATHS = [
  '/',
  '/about',
  '/admin',
  '/privacy',
  ...SHOW_PREFIXES,
  ...SHOW_PREFIXES.map((prefix) => `${prefix}/tickets`),
  ...SAOC_ONLY_EXACT,
  ...SAOC_ONLY_PREFIXES,
  ...RETIRED_PATHS,
  ...HOP_PATHS,
];
const MIN_REDIRECTS_SEEN = 20;

async function withHostedBetaEnv<T>(run: () => Promise<T>): Promise<T> {
  // Next types process.env.NODE_ENV as read-only; the test has to set it to reach the hosted wall.
  const env = process.env as Record<string, string | undefined>;
  const saved = WALL_ENV_KEYS.map((key) => [key, env[key]] as const);
  for (const key of WALL_ENV_KEYS) delete env[key];
  Object.assign(env, HOSTED_BETA_ENV);
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
}

function authenticatedRequest(host: string, path: string): NextRequest {
  // proxy.ts reads the host from the headers only; the URL's own host is irrelevant.
  return new NextRequest(`https://internal.invalid${path}`, { headers: { host, authorization: HEADER } });
}

// The response the browser gets: the proxy's own, or the /go route's when the proxy passes a hop on.
async function answer(host: string, path: string): Promise<Response> {
  const proxied = await proxy(authenticatedRequest(host, path));
  const isHop = HOP_PATHS.includes(path) && proxied.headers.get('x-middleware-next') === '1';
  return isHop ? goGet(authenticatedRequest(host, path)) : proxied;
}

test('an authenticated beta request is only ever redirected to a beta host over https', async () => {
  await withHostedBetaEnv(async () => {
    let redirects = 0;
    for (const host of BETA_HOSTNAMES) {
      for (const path of new Set([...REDIRECT_PROBE_PATHS, ...wallPathCorpus()])) {
        const response = await answer(host, path);
        assert.notEqual(response.status, 401, `${host}${path} was not authenticated`);
        const location = response.headers.get('location');
        if (location === null) continue;
        redirects += 1;
        const target = new URL(location, `https://${host}`);
        assert.equal(target.protocol, 'https:', `${host}${path} -> ${location}`);
        assert.equal(BETA_HOSTNAMES.includes(target.hostname), true, `${host}${path} -> ${location}`);
        // The hop carries the header, so its target must be a path that may carry it.
        assert.equal(isCredentialFreePath(target.pathname), false, `${host}${path} -> ${location}`);
      }
    }
    assert.ok(redirects >= MIN_REDIRECTS_SEEN, `only ${redirects} redirects seen, the proof is vacuous`);
  });
});

// ---- Paths that never carry the header ---------------------------------------------------------
// The helper repeats proxy.ts, policy.ts and next.config.ts by hand. These tests read the real
// ones, so a new off-host rewrite or a new wall exemption that the helper does not know fails here.

const ROOT = path.resolve(__dirname, '..', '..');
const WALL_RULE_FILES = ['proxy.ts', 'lib/beta-wall/policy.ts', 'lib/site-routes.ts'];
const PATH_LITERAL = /['"`](\/[A-Za-z0-9_\-./]*)['"`]/g;
// A rewrite source of the form /static/prefix/:name*, the only shape next.config.ts uses.
const PREFIX_REWRITE = /^(\/[^:*()]+)\/:[A-Za-z]+\*$/;
const LOOPBACK_ORIGIN = 'http://localhost:3002';
const MIN_OPEN_PATHS_SEEN = 10;
const EXTRA_WALL_PATHS = [
  '/_next/static/chunks/main.js',
  '/_next/static/chunks/%5Bslug%5D/page.js',
  '/_next/static/css/a..b.css',
  '/_next/static/a//b.js',
  '/_next/staticx/a.js',
  '/_next/image',
  '/images/email/logo.png',
  '/images/email/logo..png',
  '/images/email/sub/logo.png',
  '/images/email/logo.txt',
  '/images/logo.png',
  '/api/tickets/itn-evil',
  '/api/tickets/checkout',
  '/beta-wall/sign-in',
];

interface RouteRule {
  source: string;
  destination: string;
}

async function configuredRewrites(): Promise<RouteRule[]> {
  const rewrites = await nextConfig.rewrites?.();
  if (rewrites === undefined) return [];
  if (Array.isArray(rewrites)) return rewrites;
  return [...(rewrites.beforeFiles ?? []), ...(rewrites.afterFiles ?? []), ...(rewrites.fallback ?? [])];
}

const leavesTheApp = (destination: string) => !destination.startsWith('/') || destination.startsWith('//');

// The lower-cased static prefixes Next proxies to another origin (it matches case-insensitively).
async function offHostPrefixes(): Promise<string[]> {
  const external = (await configuredRewrites()).filter((rule) => leavesTheApp(rule.destination));
  return external.map((rule) => {
    const shape = PREFIX_REWRITE.exec(rule.source);
    assert.ok(shape, `rewrite source ${rule.source} has a shape this test cannot match: extend it`);
    return shape[1].toLowerCase();
  });
}

function isProxiedOffHost(prefixes: string[], pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return prefixes.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`));
}

// Every path the wall rules mention, plus near misses of each.
function wallPathCorpus(): string[] {
  const literals = WALL_RULE_FILES.flatMap((file) =>
    [...readFileSync(path.join(ROOT, file), 'utf8').matchAll(PATH_LITERAL)].map((match) => match[1]),
  );
  const variants = [...literals, ...EXTRA_WALL_PATHS].flatMap((literal) => {
    const bare = literal.replace(/\/$/, '');
    return [literal, `${literal}x`, `${bare}/x`, `${bare}/x.png`, literal.toUpperCase()];
  });
  return [...new Set(variants)];
}

// The helper cannot see the method, so the rule is the wall's answer to a GET: the sign-in POST
// path is open for POST only and keeps the header (contract A27).
async function wallRefuses(host: string, pathname: string): Promise<boolean> {
  const request = new NextRequest(`https://internal.invalid${pathname}`, { headers: { host } });
  return (await proxy(request)).status === 401;
}

test('the Firebase sign-in paths, which Next proxies to Google, never carry the header', async () => {
  const context = await installed(['localhost']);
  const origins = [...BETA_HOSTNAMES.map((host) => `https://${host}`), LOOPBACK_ORIGIN];
  const paths = [
    '/__/auth/iframe',
    '/__/auth/handler?apiKey=x',
    '/__/firebase/init.json',
    '/__/auth',
    '/__/AUTH/Handler',
    '/%5F%5F/auth/handler',
    '//__/auth/handler',
    '/x/__/auth/handler',
    '/__/hosting/anything',
    '/__/auth/%zz',
  ];
  for (const origin of origins) {
    for (const pathname of paths) {
      assert.equal(await context.headersSentTo(`${origin}${pathname}`), undefined, `${origin}${pathname}`);
    }
    // Look-alikes are ordinary walled paths and keep the header.
    for (const pathname of ['/__about', '/about__', '/a__/b', '/national-show']) {
      assert.notEqual(await context.headersSentTo(`${origin}${pathname}`), undefined, `${origin}${pathname}`);
    }
  }
});

test('no path that next.config.ts proxies to another origin can carry the header', async () => {
  const prefixes = await offHostPrefixes();
  assert.ok(prefixes.length > 0, 'no off-host rewrite found in next.config.ts, the proof is vacuous');
  const context = await installed(['localhost']);
  const origins = [...BETA_HOSTNAMES.map((host) => `https://${host}`), LOOPBACK_ORIGIN];
  for (const prefix of prefixes) {
    const paths = [prefix, `${prefix}/`, `${prefix}/handler`, `${prefix}/a/b.json`, `${prefix.toUpperCase()}/X`];
    for (const origin of origins) {
      for (const pathname of paths) {
        assert.equal(await context.headersSentTo(`${origin}${pathname}`), undefined, `${origin}${pathname}`);
      }
    }
  }
});

test('next.config.ts redirects stay inside the app, on a path that may carry the header', async () => {
  const redirects = (await nextConfig.redirects?.()) ?? [];
  assert.ok(redirects.length > 0, 'no redirect found in next.config.ts, the proof is vacuous');
  for (const rule of redirects) {
    assert.equal(leavesTheApp(rule.destination), false, `${rule.source} -> ${rule.destination}`);
    assert.equal(isCredentialFreePath(rule.destination), false, `${rule.source} -> ${rule.destination}`);
  }
});

test('the header is sent exactly where the beta wall would refuse a GET without it', async () => {
  const prefixes = await offHostPrefixes();
  const context = await installed();
  await withHostedBetaEnv(async () => {
    let openPaths = 0;
    for (const host of BETA_HOSTNAMES) {
      for (const pathname of wallPathCorpus()) {
        // The Firebase namespace is covered above: the header stays off it whatever the wall says.
        if (isProxiedOffHost(prefixes, pathname) || pathname.toLowerCase().startsWith('/__')) continue;
        const refused = await wallRefuses(host, pathname);
        const carries = (await context.headersSentTo(`https://${host}${pathname}`)) !== undefined;
        if (!refused) openPaths += 1;
        assert.equal(carries, refused, `${host}${pathname}: wall refuses=${refused}, header sent=${carries}`);
      }
    }
    assert.ok(openPaths >= MIN_OPEN_PATHS_SEEN, `only ${openPaths} open paths seen, the proof is vacuous`);
  });
});

test('an authenticated beta request is never rewritten to another origin by the proxy', async () => {
  await withHostedBetaEnv(async () => {
    for (const host of BETA_HOSTNAMES) {
      for (const pathname of wallPathCorpus()) {
        if (isCredentialFreePath(pathname)) continue;
        const rewrite = (await proxy(authenticatedRequest(host, pathname))).headers.get('x-middleware-rewrite');
        if (rewrite === null) continue;
        assert.equal(new URL(rewrite).hostname, 'internal.invalid', `${host}${pathname} -> ${rewrite}`);
      }
    }
  });
});
