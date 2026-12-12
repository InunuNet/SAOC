import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import { NextRequest } from 'next/server';

import nextConfig from '../next.config';
import { isFirebaseAuthProxyPath, proxy } from '../proxy';

const HOSTS = ['saoc.co.za', 'beta.saoc.co.za', 'nos.saoc.co.za', 'beta.nos.saoc.co.za'];
const PATHS = ['/__/auth/handler', '/__/auth/iframe', '/__/firebase/init.json'];

// Fake values in the shape of what a signed-in visitor's browser sends to our own host.
const VISITOR_CREDENTIALS = {
  cookie: '__Host-saoc_beta_pass=v1.fake.fake; __session=fake-admin-session',
  authorization: `Basic ${btoa('fake-wall-user:fake-wall-password')}`,
  'proxy-authorization': 'Basic ZmFrZTpmYWtl',
};
const CREDENTIAL_HEADERS = Object.keys(VISITOR_CREDENTIALS);
const HARMLESS_HEADERS = {
  accept: 'text/html',
  'user-agent': 'fake-browser',
  'accept-language': 'en-ZA',
};
const REPO_ROOT = path.resolve(__dirname, '..');

function credentialedRequest(host: string, pathAndQuery: string, method = 'GET'): NextRequest {
  const headers = { host, ...HARMLESS_HEADERS, ...VISITOR_CREDENTIALS };
  return new NextRequest(`https://${host}${pathAndQuery}`, { method, headers });
}

// The request headers Next holds after the proxy answered, which are the ones it copies to an
// external rewrite. Same rule as Next's router (resolve-routes.js): when the proxy names an
// override list, every other request header is dropped and the listed ones take the proxy's value.
function forwardedRequestHeaders(request: NextRequest, response: Response): Headers {
  const override = response.headers.get('x-middleware-override-headers');
  if (override === null) return new Headers(request.headers);
  const forwarded = new Headers();
  for (const name of override.split(',').map((entry) => entry.trim())) {
    const value = response.headers.get(`x-middleware-request-${name}`);
    if (name !== '' && value !== null) forwarded.set(name, value);
  }
  return forwarded;
}

function assertNoCredentialsForwarded(request: NextRequest, response: Response, label: string) {
  const forwarded = forwardedRequestHeaders(request, response);
  for (const name of CREDENTIAL_HEADERS) {
    assert.equal(forwarded.get(name), null, `${label}: ${name} would be forwarded upstream`);
    assert.equal(response.headers.get(`x-middleware-request-${name}`), null, `${label}: ${name}`);
  }
}

interface RouteRule {
  source: string;
  destination: string;
}

const PREFIX_REWRITE = /^(\/[^:*()]+)\/:[A-Za-z]+\*$/;

// The static prefix of every rewrite in next.config.ts whose destination is another origin.
async function offSiteRewritePrefixes(): Promise<string[]> {
  const rewrites = await nextConfig.rewrites?.();
  assert.ok(rewrites !== undefined, 'next.config.ts has no rewrites, the proof is vacuous');
  const { beforeFiles = [], afterFiles = [], fallback = [] } = Array.isArray(rewrites)
    ? { afterFiles: rewrites }
    : rewrites;
  const rules: RouteRule[] = [...beforeFiles, ...afterFiles, ...fallback];
  const leavesTheSite = (to: string) => !to.startsWith('/') || to.startsWith('//');
  return rules.filter((rule) => leavesTheSite(rule.destination)).map((rule) => {
    const shape = PREFIX_REWRITE.exec(rule.source);
    assert.ok(shape, `rewrite source ${rule.source} has a shape this test cannot match: extend it`);
    return shape[1];
  });
}

test('the Firebase handler paths pass straight through on every host', async () => {
  for (const host of HOSTS) {
    for (const path of PATHS) {
      // No Authorization header: the beta wall must not stop these, and nothing rewrites them.
      const request = new NextRequest(`https://${host}${path}?apiKey=k`, { headers: { host } });
      const response = await proxy(request);
      const label = `${host}${path}`;
      assert.equal(response.status, 200, label);
      assert.equal(response.headers.get('x-middleware-next'), '1', label);
      assert.equal(response.headers.get('x-middleware-rewrite'), null, label);
      assert.equal(response.headers.get('location'), null, label);
      assert.equal(response.headers.get('www-authenticate'), null, label);
    }
  }
});

test('encoded or traversal paths under the Firebase prefixes are refused with 400', async () => {
  const bad = [
    '/__/auth/%252e%252e/robots.txt',
    '/__/firebase/%2e%2e%2fx',
    '/__/AUTH/%252e%252e/x',
    '/__/auth/..%2fadmin',
    '/__/auth//x',
    '/__/auth/a%5cb',
  ];
  for (const host of HOSTS) {
    for (const path of bad) {
      const request = new NextRequest(`https://${host}${path}`, { headers: { host } });
      const response = await proxy(request);
      const label = `${host}${path}`;
      assert.equal(response.status, 400, label);
      assert.equal(response.headers.get('x-middleware-next'), null, label);
      assert.equal(response.headers.get('x-middleware-rewrite'), null, label);
    }
  }
});

test('real Firebase handler paths with a query still pass through on every host', async () => {
  const good = ['/__/auth/handler?apiKey=x&authType=signInViaPopup', '/__/auth/iframe.js'];
  for (const host of HOSTS) {
    for (const path of good) {
      const request = new NextRequest(`https://${host}${path}`, { headers: { host } });
      const response = await proxy(request);
      const label = `${host}${path}`;
      assert.equal(response.status, 200, label);
      assert.equal(response.headers.get('x-middleware-next'), '1', label);
    }
  }
});

test('only the two Firebase prefixes qualify', () => {
  assert.equal(isFirebaseAuthProxyPath('/__/auth/handler'), true);
  assert.equal(isFirebaseAuthProxyPath('/__/firebase/init.json'), true);
  for (const path of ['/__/auth', '/__/authx/handler', '/__/other/x', '/admin', '/__/auth/../admin']) {
    assert.equal(isFirebaseAuthProxyPath(path), false, path);
  }
});

test('the Firebase upstream never receives a visitor cookie or Authorization header', async () => {
  const targets = [
    ...PATHS,
    '/__/auth/handler?apiKey=k&authType=signInViaPopup',
    '/__/auth/iframe.js',
    '/__/auth/',
  ];
  for (const host of HOSTS) {
    for (const target of targets) {
      // POST too: Apple answers the sign-in with a form post to the handler.
      for (const method of ['GET', 'POST']) {
        const request = credentialedRequest(host, target, method);
        const response = await proxy(request);
        const label = `${method} ${host}${target}`;
        assert.equal(response.status, 200, label);
        assert.equal(response.headers.get('x-middleware-next'), '1', label);
        assert.equal(response.headers.get('x-middleware-rewrite'), null, label);
        assert.notEqual(response.headers.get('x-middleware-override-headers'), null, label);
        assertNoCredentialsForwarded(request, response, label);
        // Everything else still reaches the handler, so sign-in behaves as before.
        const forwarded = forwardedRequestHeaders(request, response);
        for (const [name, value] of Object.entries(HARMLESS_HEADERS)) {
          assert.equal(forwarded.get(name), value, `${label}: ${name}`);
        }
      }
    }
  }
});

test('a request with no credentials is forwarded with its headers intact', async () => {
  for (const host of HOSTS) {
    for (const target of PATHS) {
      const headers = { host, ...HARMLESS_HEADERS };
      const request = new NextRequest(`https://${host}${target}`, { headers });
      const forwarded = forwardedRequestHeaders(request, await proxy(request));
      assert.deepEqual([...forwarded].sort(), [...request.headers].sort(), `${host}${target}`);
    }
  }
});

test('a path the rewrite matches but the bypass does not is refused, not forwarded', async () => {
  // Next matches rewrite sources case-insensitively, and `:path*` also matches the bare prefix.
  const variants = [
    '/__/AUTH/handler',
    '/__/Auth/iframe',
    '/__/auth',
    '/__/AUTH',
    '/__/FIREBASE/init.json',
    '/__/firebase',
  ];
  for (const host of HOSTS) {
    for (const target of variants) {
      const response = await proxy(credentialedRequest(host, target));
      const label = `${host}${target}`;
      assert.equal(response.status, 400, label);
      assert.equal(response.headers.get('x-middleware-next'), null, label);
      assert.equal(response.headers.get('x-middleware-rewrite'), null, label);
    }
  }
});

test('every off-site rewrite in next.config.ts is forwarded without credentials', async () => {
  const prefixes = await offSiteRewritePrefixes();
  assert.ok(prefixes.length > 0, 'no off-site rewrite in next.config.ts, the proof is vacuous');
  for (const prefix of prefixes) {
    for (const host of HOSTS) {
      for (const target of [`${prefix}/x`, `${prefix}/a/b.json`, `${prefix}/x?y=1`]) {
        const request = credentialedRequest(host, target);
        const response = await proxy(request);
        assert.equal(response.headers.get('x-middleware-next'), '1', `${host}${target}`);
        assertNoCredentialsForwarded(request, response, `${host}${target}`);
      }
      for (const target of [prefix, `${prefix.toUpperCase()}/X`]) {
        const refused = await proxy(credentialedRequest(host, target));
        assert.equal(refused.status, 400, `${host}${target}`);
      }
    }
  }
});

// The proof above rests on how this Next version treats the proxy's answer. If an upgrade moves
// any of this, re-read the router before trusting the stripping: the request-header override must
// be applied to the request object before the beforeFiles rewrites run, and the external rewrite
// must proxy that same request object.
test('Next applies the request-header override before it proxies an external rewrite', () => {
  const requireFromRepo = createRequire(path.join(REPO_ROOT, 'package.json'));
  const nextRoot = path.dirname(requireFromRepo.resolve('next/package.json'));
  const routerDir = path.join(nextRoot, 'dist', 'server', 'lib');
  const read = (...parts: string[]) => readFileSync(path.join(routerDir, ...parts), 'utf8');
  const resolveRoutes = read('router-utils', 'resolve-routes.js');
  const overrideAt = resolveRoutes.indexOf("middlewareHeaders['x-middleware-override-headers']");
  assert.notEqual(overrideAt, -1, 'resolve-routes.js no longer reads the override list');
  assert.match(
    resolveRoutes.slice(overrideAt),
    /if \(!overriddenHeaders\.has\(key\)\) \{\s*delete req\.headers\[key\];/,
  );
  const middlewareAt = resolveRoutes.search(/name: 'middleware'\s/);
  const beforeFilesAt = resolveRoutes.indexOf('fsChecker.rewrites.beforeFiles');
  assert.ok(middlewareAt !== -1 && beforeFilesAt !== -1, 'route order markers not found');
  assert.ok(middlewareAt < beforeFilesAt, 'the proxy no longer runs before beforeFiles rewrites');
  assert.match(
    read('router-server.js'),
    /proxyRequest\)\(req, res, parsedUrl/,
    'router-server.js no longer proxies the same request object',
  );
});
