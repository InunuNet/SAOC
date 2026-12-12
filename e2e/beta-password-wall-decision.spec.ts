// e2e/beta-password-wall-decision.spec.ts
// Mission beta-password-wall F1 — GOLDEN FILE, authored by @architect. Pure
// unit-style tests of proxy.ts's exported decision functions and
// lib/beta-public-launch.ts's isPubliclyLaunched — no browser, no running
// server, the same convention as every plain-Node `test()` block elsewhere in
// this repo's e2e/ directory. @dev implements proxy.ts, lib/beta-public-launch.ts
// and the app/robots.ts change against this spec, not against prose; if an
// assertion here seems wrong, escalate to @architect rather than loosening it.
//
// HOST-AGNOSTIC BY DESIGN (team-lead override, 2026-10-06): there is no
// host-based bypass anywhere in this suite — the wall, the noindex header, and
// robots.ts's disallow-all all apply on every host until SITE_PUBLIC_LAUNCH is
// exactly 'true'. See lib/beta-public-launch.ts's header comment for why.
//
// CDN CACHE HEADERS (F1 retry 1, 2026-10-06): the response-shape tests below only
// prove what proxy() itself returns. Whether those headers SURVIVE Next's own
// rendering is a separate question these unit tests cannot answer — that is
// proven against a real `next start` build by
// contracts/checks/beta-password-wall/check-cache-headers.mjs.
import { expect, test } from '@playwright/test';
import { NextRequest } from 'next/server';

import { isPubliclyLaunched } from '../lib/beta-public-launch';
import {
  WALL_CACHE_CONTROL,
  WALL_MARKER_COOKIE,
  WALL_STATIC_CACHE_CONTROL,
  constantTimeEqual,
  decideBasicAuth,
  isExemptPath,
  isPublicEmailLogo,
  proxy,
} from '../proxy';

const EXEMPT_PATHS = [
  '/api/tickets/itn',
  '/api/tickets/ozow-itn',
  '/api/vendors/stand-payment/payfast-itn',
  '/api/vendors/stand-payment/ozow-itn',
  '/api/revalidate',
  '/api/admin/reconcile-orders',
  '/api/csp-report',
];

function basicAuthHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}

test.describe('lib/beta-public-launch.ts isPubliclyLaunched — exact match, fail closed', () => {
  test('exactly "true" is the only value that launches', () => {
    expect(isPubliclyLaunched('true')).toBe(true);
  });

  test('unset, near-miss, and non-exact values all stay walled', () => {
    expect(isPubliclyLaunched(undefined)).toBe(false);
    expect(isPubliclyLaunched('')).toBe(false);
    expect(isPubliclyLaunched('TRUE')).toBe(false);
    expect(isPubliclyLaunched('True')).toBe(false);
    expect(isPubliclyLaunched('1')).toBe(false);
    expect(isPubliclyLaunched('yes')).toBe(false);
    expect(isPubliclyLaunched(' true')).toBe(false);
    expect(isPubliclyLaunched('true ')).toBe(false);
  });
});

test.describe('proxy.ts isExemptPath — exact match only', () => {
  for (const path of EXEMPT_PATHS) {
    test(`${path} is exempt`, () => {
      expect(isExemptPath(path)).toBe(true);
    });
  }

  test('near-miss paths are NOT exempt (no prefix matching)', () => {
    expect(isExemptPath('/api/tickets/itn-evil')).toBe(false);
    expect(isExemptPath('/api/tickets/itn/')).toBe(false);
    expect(isExemptPath('/api/revalidate/../admin')).toBe(false);
    // what /api/revalidate/../admin actually resolves to once a real URL parses
    // and normalises it — also must not be exempt.
    expect(isExemptPath(new URL('https://x/api/revalidate/../admin').pathname)).toBe(false);
    expect(isExemptPath('/api/admin')).toBe(false);
    expect(isExemptPath('/api/admin/reconcile-orders/')).toBe(false);
    expect(isExemptPath('/')).toBe(false);
  });
});

test.describe('proxy.ts constantTimeEqual', () => {
  test('equal strings match', async () => {
    expect(await constantTimeEqual('correct-password', 'correct-password')).toBe(true);
  });

  test('different strings, including different lengths, do not match', async () => {
    expect(await constantTimeEqual('correct-password', 'wrong-password')).toBe(false);
    expect(await constantTimeEqual('short', 'a-much-longer-value')).toBe(false);
    expect(await constantTimeEqual('', 'nonempty')).toBe(false);
    expect(await constantTimeEqual('', '')).toBe(true);
  });
});

test.describe('proxy.ts decideBasicAuth', () => {
  const baseInput = {
    pathname: '/',
    authorizationHeader: null as string | null,
    expectedUser: 'councilbeta',
    expectedPassword: 's3cr3t-value',
    isProduction: true,
    publiclyLaunched: false,
  };

  for (const path of EXEMPT_PATHS) {
    test(`exempt path ${path} always allowed, no credentials, not launched`, async () => {
      const allowed = await decideBasicAuth({
        ...baseInput,
        pathname: path,
        authorizationHeader: null,
      });
      expect(allowed).toBe(true);
    });
  }

  test('publiclyLaunched=true always allows, even with no credentials configured', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      publiclyLaunched: true,
      expectedUser: undefined,
      expectedPassword: undefined,
      authorizationHeader: null,
    });
    expect(allowed).toBe(true);
  });

  test('FAIL CLOSED: unconfigured credentials in production, not launched, denies every non-exempt request', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      expectedUser: undefined,
      expectedPassword: undefined,
      authorizationHeader: null,
    });
    expect(allowed).toBe(false);
  });

  test('BYPASS: unconfigured credentials outside production (local dev) allow the request', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      expectedUser: undefined,
      expectedPassword: undefined,
      authorizationHeader: null,
      isProduction: false,
    });
    expect(allowed).toBe(true);
  });

  test('no Authorization header, credentials configured -> denied (401)', async () => {
    const allowed = await decideBasicAuth({ ...baseInput, authorizationHeader: null });
    expect(allowed).toBe(false);
  });

  test('wrong password, correctly Basic-encoded -> denied (401)', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      authorizationHeader: basicAuthHeader('councilbeta', 'the-wrong-password'),
    });
    expect(allowed).toBe(false);
  });

  test('wrong username, correct password -> denied (401)', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      authorizationHeader: basicAuthHeader('someone-else', 's3cr3t-value'),
    });
    expect(allowed).toBe(false);
  });

  test('malformed Authorization header (not Basic, no colon, or invalid base64) -> denied', async () => {
    expect(await decideBasicAuth({ ...baseInput, authorizationHeader: 'Bearer abc123' })).toBe(
      false,
    );
    expect(
      await decideBasicAuth({
        ...baseInput,
        authorizationHeader: `Basic ${Buffer.from('no-colon-here').toString('base64')}`,
      }),
    ).toBe(false);
    expect(
      await decideBasicAuth({ ...baseInput, authorizationHeader: 'Basic not-valid-base64!!!' }),
    ).toBe(false);
  });

  test('correct credentials, correctly Basic-encoded -> allowed (200)', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      authorizationHeader: basicAuthHeader('councilbeta', 's3cr3t-value'),
    });
    expect(allowed).toBe(true);
  });

  test('exempt path wins even with a garbage Authorization header', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      pathname: '/api/revalidate',
      authorizationHeader: 'not even close to Basic auth',
    });
    expect(allowed).toBe(true);
  });
});

test.describe('proxy() end-to-end response shape', () => {
  const ORIGINAL_ENV = { ...process.env };

  test.afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  function requestFor(url: string, authorization?: string): NextRequest {
    const requestHeaders = new Headers();
    // The proxy classifies the environment from the host headers (lib/deploy-env.ts).
    requestHeaders.set('host', new URL(url).host);
    if (authorization) requestHeaders.set('authorization', authorization);
    return new NextRequest(url, { headers: requestHeaders });
  }

  // next's global.d.ts augments ProcessEnv.NODE_ENV as readonly, so a direct
  // `process.env.NODE_ENV = ...` fails tsc (TS2540) even though the runtime
  // property is a perfectly ordinary mutable string. Object.defineProperty
  // reassigns the same property through a route the type checker doesn't
  // special-case, with identical runtime behaviour. Safe to redefine per-test:
  // the afterEach above replaces `process.env` wholesale with a fresh
  // `{ ...ORIGINAL_ENV }` object, which carries no descriptor from this call,
  // so nothing here leaks between tests.
  function setNodeEnv(value: 'production' | 'development' | 'test'): void {
    Object.defineProperty(process.env, 'NODE_ENV', {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }

  test('denied beta request: 401 with no Basic challenge, and noindex', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(requestFor('https://beta.saoc.co.za/'));

    expect(response.status).toBe(401);
    // The beta hosts show the styled sign-in page instead of the browser's password box
    // (docs/beta-wall-signin.md), so a refusal there carries no challenge header.
    expect(response.headers.get('WWW-Authenticate')).toBeNull();
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.get('Cache-Control')).toBe(WALL_CACHE_CONTROL);
    expect(response.headers.getSetCookie()).toContain(WALL_MARKER_COOKIE);
  });

  test('allowed request (correct credentials): 200 and still noindex (not launched)', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(
      requestFor('https://beta.saoc.co.za/', basicAuthHeader('councilbeta', 's3cr3t-value')),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.get('Cache-Control')).toBe(WALL_CACHE_CONTROL);
    expect(response.headers.getSetCookie()).toContain(WALL_MARKER_COOKIE);
  });

  test('wall cache headers: private + no-store, never shared-cacheable', () => {
    const directives = WALL_CACHE_CONTROL.split(',').map((d) => d.trim());
    expect(directives).toContain('private');
    expect(directives).toContain('no-store');
    expect(directives).not.toContain('public');
    expect(directives.some((d) => d.startsWith('s-maxage'))).toBe(false);
    expect(WALL_MARKER_COOKIE.startsWith('saoc_beta_wall=')).toBe(true);
  });

  test('authed /_next/static asset: one-hour private browser cache, marker cookie kept', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(
      requestFor(
        'https://nos.saoc.co.za/_next/static/chunks/abc123.js',
        basicAuthHeader('councilbeta', 's3cr3t-value'),
      ),
    );

    expect(response.headers.get('Cache-Control')).toBe(WALL_STATIC_CACHE_CONTROL);
    expect(WALL_STATIC_CACHE_CONTROL).toBe('private, max-age=3600');
    expect(WALL_STATIC_CACHE_CONTROL).not.toContain('immutable');
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.getSetCookie()).toContain(WALL_MARKER_COOKIE);
  });

  test('authed /images/_opt asset: one-hour private cache, marker cookie kept', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(
      requestFor(
        'https://nos.saoc.co.za/images/_opt/hero-1280.webp',
        basicAuthHeader('councilbeta', 's3cr3t-value'),
      ),
    );

    expect(response.headers.get('Cache-Control')).toBe(WALL_STATIC_CACHE_CONTROL);
    expect(response.headers.getSetCookie()).toContain(WALL_MARKER_COOKIE);
  });

  test('development server: static assets stay no-store so Next dev headers and fresh chunks win', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('development');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    for (const path of ['/_next/static/chunks/abc123.js', '/images/_opt/hero-1280.webp']) {
      const response = await proxy(
        requestFor(`https://beta.saoc.co.za${path}`, basicAuthHeader('councilbeta', 's3cr3t-value')),
      );
      expect(response.headers.get('Cache-Control'), path).toBe(WALL_CACHE_CONTROL);
    }
  });

  test('NOS host: /images/_opt image file gets the hour cache; no file or non-image does not', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';
    process.env.NEXT_PUBLIC_NOS_SITE_URL = 'https://nos.saoc.co.za';
    process.env.NEXT_PUBLIC_SAOC_SITE_URL = 'https://saoc.co.za';
    const auth = basicAuthHeader('councilbeta', 's3cr3t-value');

    const image = await proxy(requestFor('https://nos.saoc.co.za/images/_opt/x.webp', auth));
    expect(image.headers.get('Cache-Control')).toBe(WALL_STATIC_CACHE_CONTROL);

    for (const path of ['/images/_opt', '/images/_opt/', '/images/_opt/x.txt', '/images/_opt/a/b.webp']) {
      const response = await proxy(requestFor(`https://nos.saoc.co.za${path}`, auth));
      expect(response.headers.get('Cache-Control'), path).toBe(WALL_CACHE_CONTROL);
    }
  });

  test('authed page and API route stay no-store; lookalike static prefix does not match', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';
    const auth = basicAuthHeader('councilbeta', 's3cr3t-value');

    for (const path of ['/', '/privacy', '/api/events.ics', '/_next/staticfoo', '/images/_optional/a.webp']) {
      const response = await proxy(requestFor(`https://beta.saoc.co.za${path}`, auth));
      expect(response.headers.get('Cache-Control'), path).toBe(WALL_CACHE_CONTROL);
      expect(response.headers.getSetCookie(), path).toContain(WALL_MARKER_COOKIE);
    }
  });

  test('unauthenticated asset request: still 401, no-store, marker cookie', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    for (const path of ['/_next/static/chunks/abc123.js', '/images/_opt/hero-1280.webp']) {
      const response = await proxy(requestFor(`https://nos.saoc.co.za${path}`));
      expect(response.status, path).toBe(401);
      expect(response.headers.get('Cache-Control'), path).toBe(WALL_CACHE_CONTROL);
      expect(response.headers.getSetCookie(), path).toContain(WALL_MARKER_COOKIE);
    }
  });

  test('after launch: static assets get no proxy Cache-Control at all (Next owns it)', async () => {
    process.env.SITE_PUBLIC_LAUNCH = 'true';
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(requestFor('https://saoc.co.za/_next/static/chunks/abc123.js'));

    expect(response.headers.get('Cache-Control')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('exempt webhook path while walled: passes through, still uncacheable', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(requestFor('https://beta.saoc.co.za/api/tickets/itn'));

    expect(response.status).toBe(200);
    expect(response.headers.get('WWW-Authenticate')).toBeNull();
    expect(response.headers.get('Cache-Control')).toBe(WALL_CACHE_CONTROL);
  });

  test('SITE_PUBLIC_LAUNCH="true": never noindexed and never challenged, even on the real production host, even with no Authorization header', async () => {
    process.env.SITE_PUBLIC_LAUNCH = 'true';
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(requestFor('https://saoc.co.za/'));

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Robots-Tag')).toBeNull();
    expect(response.headers.get('WWW-Authenticate')).toBeNull();
    // Launch hands caching back to Next: proxy adds no Cache-Control and no marker.
    expect(response.headers.get('Cache-Control')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('SITE_PUBLIC_LAUNCH="TRUE" (wrong case) still walls the site', async () => {
    process.env.SITE_PUBLIC_LAUNCH = 'TRUE';
    setNodeEnv('production');
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const response = await proxy(requestFor('https://saoc.co.za/'));

    expect(response.status).toBe(401);
    // Off the beta hosts a walled site still asks with the Basic challenge.
    expect(response.headers.get('WWW-Authenticate')).toContain('Basic');
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(response.headers.get('Cache-Control')).toBe(WALL_CACHE_CONTROL);
  });
});

test.describe('proxy.ts public email logos past the beta wall', () => {
  const ORIGINAL_ENV = { ...process.env };

  test.afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  const ALLOWED = [
    '/images/email/nos-ink-purple-vertical-96h.png',
    '/images/email/logo.jpeg',
    '/images/email/a-b_c.1.svg',
    '/images/email/x.webp',
  ];
  const DENIED = [
    '/images/email',
    '/images/email/',
    '/images/email/nested/logo.png',
    '/images/email/../admin/x.png',
    '/images/email/%2e%2e/x.png',
    '/images/email/%2e%2e%2fx.png',
    '/images/email/..%2fx.png',
    '/images/email/logo.png/',
    '/images/email/logo.txt',
    '/images/email/logo.html',
    '/images/email/..png',
    '//images/email/logo.png',
    '/images/emailx/logo.png',
    '/images/other/logo.png',
    '/images/email/.png',
    '/admin',
    '/',
  ];
  const baseInput = {
    authorizationHeader: null as string | null,
    expectedUser: 'councilbeta',
    expectedPassword: 's3cr3t-value',
    isProduction: true,
    publiclyLaunched: false,
  };

  for (const path of ALLOWED) {
    test(`${path} passes on GET and HEAD without credentials`, async () => {
      expect(isPublicEmailLogo(path, 'GET')).toBe(true);
      for (const method of ['GET', 'HEAD']) {
        expect(await decideBasicAuth({ ...baseInput, pathname: path, method })).toBe(true);
      }
    });
  }

  for (const path of DENIED) {
    test(`${path} stays walled`, async () => {
      expect(isPublicEmailLogo(path, 'GET')).toBe(false);
      expect(await decideBasicAuth({ ...baseInput, pathname: path, method: 'GET' })).toBe(false);
    });
  }

  test('other methods and a missing method stay walled', async () => {
    const pathname = '/images/email/logo.png';
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'get', undefined]) {
      expect(await decideBasicAuth({ ...baseInput, pathname, method })).toBe(false);
    }
  });

  test('an unknown host never accepts the logo path', async () => {
    const allowed = await decideBasicAuth({
      ...baseInput,
      pathname: '/images/email/logo.png',
      method: 'GET',
      acceptCredentials: false,
    });
    expect(allowed).toBe(false);
  });

  function betaRequest(path: string, method = 'GET'): NextRequest {
    const headers = new Headers({ host: 'beta.saoc.co.za' });
    return new NextRequest(`https://beta.saoc.co.za${path}`, { method, headers });
  }

  test('proxy(): beta logo is 200, everything else is 401', async () => {
    delete process.env.SITE_PUBLIC_LAUNCH;
    Object.defineProperty(process.env, 'NODE_ENV', {
      value: 'production',
      configurable: true,
      writable: true,
      enumerable: true,
    });
    process.env.BETA_BASIC_AUTH_USER = 'councilbeta';
    process.env.BETA_BASIC_AUTH_PASSWORD = 's3cr3t-value';

    const ok = await proxy(betaRequest('/images/email/nos-ink-purple-vertical-96h.png?x=1'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');

    const walled = ['/images/email/%2e%2e/admin', '/images/email/x.txt', '/images/other/x.png', '/'];
    for (const path of walled) {
      expect((await proxy(betaRequest(path))).status).toBe(401);
    }
    expect((await proxy(betaRequest('/images/email/logo.png', 'POST'))).status).toBe(401);
  });
});
