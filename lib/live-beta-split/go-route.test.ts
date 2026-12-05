// The /go cross-site hop, route handler and resolver (74e384b4 / ac03b4e60). The proxy lets a hop
// through; app/go/[...path]/route.ts sends the 308. Open-redirect vectors must never change the
// Location origin, which comes only from the fixed origin table of the request's environment.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as goRoute from '../../app/go/[...path]/route';
import { crossSiteHref, originsFor, resolveCrossSiteHop } from '../../lib/deploy-env';
import type { KnownEnv } from '../../lib/deploy-env';

const HOST_OF: Record<KnownEnv, Record<'saoc' | 'nos', string>> = {
  live: { saoc: 'saoc.co.za', nos: 'nos.saoc.co.za' },
  beta: { saoc: 'beta.saoc.co.za', nos: 'beta.nos.saoc.co.za' },
  local: { saoc: 'localhost:3000', nos: 'nos.localhost:3000' },
};
const ENVS: KnownEnv[] = ['live', 'beta', 'local'];
const TARGETS = ['nos', 'saoc'] as const;

// Each vector is the part after /go/{target}; some are the literal request path, some carry a query.
const VECTORS: string[] = [
  '//evil.example',
  '/%2F%2Fevil.example',
  '/\\evil.example',
  '/%5Cevil.example',
  '/@evil.example',
  '/https:/evil.example',
  '/https://evil.example',
  '/..%2F..%2F',
  '/../../evil.example',
  '/%0d%0aLocation:%20https://evil.example',
  '/x%0d%0a',
  '?next=https://evil.example',
  '/x?next=https://evil.example',
  '///evil.example/x',
  '/%2e%2e/%2e%2e/evil.example',
  '/%00evil.example',
  '/ evil.example',
];

function routeRequest(path: string, host: string, extra: Record<string, string> = {}): Request {
  return new Request(`https://internal.invalid${path}`, { headers: { host, ...extra } });
}

async function withLocalEnv<T>(run: () => Promise<T> | T): Promise<T> {
  const mutable = process.env as Record<string, string | undefined>;
  const keys = ['K_SERVICE', 'NEXT_PUBLIC_SAOC_SITE_URL', 'NEXT_PUBLIC_NOS_SITE_URL', 'NODE_ENV'];
  const saved = keys.map((k) => [k, mutable[k]] as const);
  for (const k of keys) delete mutable[k];
  try {
    return await run();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete mutable[k];
      else mutable[k] = v;
    }
  }
}

test('route: every open-redirect vector keeps the Location on the table origin (live, beta, local; both targets)', async () => {
  await withLocalEnv(async () => {
    let redirects = 0;
    for (const env of ENVS) {
      const table = originsFor(env);
      for (const target of TARGETS) {
        // The request arrives on a host of the same environment; the hop goes to `target`.
        const host = HOST_OF[env][target === 'nos' ? 'saoc' : 'nos'];
        for (const vector of VECTORS) {
          const res = goRoute.GET(routeRequest(`/go/${target}${vector}`, host));
          const label = `${env} ${host} /go/${target}${vector} -> ${res.status} ${res.headers.get('location')}`;
          if (res.status === 404) {
            assert.equal(res.headers.get('location'), null, label);
            continue;
          }
          redirects += 1;
          assert.equal(res.status, 308, label);
          const loc = res.headers.get('location') ?? '';
          assert.equal(new URL(loc).origin, table[target], label);
          assert.doesNotMatch(loc, /[\r\n]/, label);
          assert.equal(new URL(loc).username + new URL(loc).password, '', label);
          assert.ok(loc.startsWith(`${table[target]}/`), label);
        }
      }
    }
    assert.ok(redirects >= ENVS.length * TARGETS.length * 8, `only ${redirects} vectors reached a Location: the rows are vacuous`);
  });
});

test('resolver: the same vectors, called directly, never leave the table origin and never carry CR or LF', async () => {
  await withLocalEnv(() => {
    for (const env of ENVS) {
      const table = originsFor(env);
      for (const target of TARGETS) {
        for (const vector of VECTORS) {
          const q = vector.indexOf('?');
          const pathname = `/go/${target}${q === -1 ? vector : vector.slice(0, q)}`;
          const search = q === -1 ? '' : vector.slice(q);
          const hop = resolveCrossSiteHop(pathname, search, env);
          if (hop === null) continue;
          const label = `${env} ${pathname}${search} -> ${hop}`;
          assert.equal(new URL(hop).origin, table[target], label);
          assert.ok(hop.startsWith(`${table[target]}/`), label);
          assert.doesNotMatch(hop, /[\r\n]/, label);
        }
      }
    }
    // Raw CR and LF in the path are not a hop at all.
    for (const env of ENVS) {
      for (const raw of ['/go/nos/x\r\nLocation: https://evil.example', '/go/nos/\nx', '/go/nos/\rx']) {
        assert.equal(resolveCrossSiteHop(raw, '', env), null, JSON.stringify(raw));
      }
    }
    // Non-vacuous: the plain forms do resolve.
    assert.equal(resolveCrossSiteHop('/go/nos/tickets', '?a=1', 'beta'), 'https://beta.nos.saoc.co.za/tickets?a=1');
    assert.equal(resolveCrossSiteHop('/go/saoc//x', '', 'live'), `${originsFor('live').saoc}/x`);
  });
});

test('route: an unknown environment is 404 with no Location, whatever the path', async () => {
  await withLocalEnv(() => {
    const unknown: Array<Record<string, string>> = [
      { host: 'evil.example' },
      { host: '203.0.113.7' },
      { host: 'saoc.co.za', 'x-forwarded-host': 'beta.saoc.co.za' },
      { host: 'beta.saoc.co.za', 'x-forwarded-host': 'saoc.co.za' },
      { host: 'beta.saoc.co.za', 'x-forwarded-host': 'evil.example' },
      { host: 'saoc.co.za, beta.saoc.co.za' },
      { host: 'saoc-prod--saoc-webapp.europe-west4.hosted.app' },
    ];
    for (const headers of unknown) {
      for (const path of ['/go/nos/tickets', '/go/saoc', '/go/nos/']) {
        const res = new Request(`https://internal.invalid${path}`, { headers });
        const out = goRoute.GET(res);
        assert.equal(out.status, 404, `${JSON.stringify(headers)} ${path}`);
        assert.equal(out.headers.get('location'), null);
      }
    }
    // No Host header at all.
    const bare = goRoute.GET(new Request('https://internal.invalid/go/nos/tickets'));
    assert.equal(bare.status, 404);
    assert.equal(bare.headers.get('location'), null);
  });
});

test('route: a mismatching Host and X-Forwarded-Host never produces a hop (the target is never read from a host)', async () => {
  await withLocalEnv(() => {
    for (const [host, xfh] of [['saoc.co.za', 'nos.saoc.co.za'], ['beta.saoc.co.za', 'beta.nos.saoc.co.za'], ['beta.saoc.co.za', 'saoc.co.za']]) {
      const res = goRoute.GET(routeRequest('/go/nos/tickets', host, { 'x-forwarded-host': xfh }));
      assert.equal(res.status === 404 || res.status === 308, true);
      if (res.status === 308) {
        // Only acceptable when both headers name one environment: then the origin is still the table's.
        assert.equal(new URL(res.headers.get('location') ?? '').origin, originsFor(host.startsWith('beta') ? 'beta' : 'live').nos);
      }
    }
    const split = goRoute.GET(routeRequest('/go/nos/tickets', 'saoc.co.za', { 'x-forwarded-host': 'beta.saoc.co.za' }));
    assert.equal(split.status, 404);
  });
});

test('route: /go/nos and /go/nos/ both answer one 308 to the target root, never to another /go path', async () => {
  await withLocalEnv(() => {
    for (const env of ENVS) {
      for (const target of TARGETS) {
        const host = HOST_OF[env][target === 'nos' ? 'saoc' : 'nos'];
        for (const path of [`/go/${target}`, `/go/${target}/`]) {
          const res = goRoute.GET(routeRequest(path, host));
          assert.equal(res.status, 308, `${env} ${path}`);
          assert.equal(res.headers.get('location'), `${originsFor(env)[target]}/`, `${env} ${path}`);
        }
      }
    }
  });
});

test('route: only GET is exported, so POST, PUT, PATCH, DELETE are the framework 405 and HEAD rides on GET', () => {
  const methods = Object.keys(goRoute).filter((k) => /^[A-Z]+$/.test(k));
  assert.deepEqual(methods, ['GET']);
  for (const forbidden of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assert.equal(forbidden in goRoute, false, forbidden);
  }
});

// Ruling: /go/nos/ taking the framework's slash-collapse redirect first is accepted only because
// nothing links to it. crossSiteHref emits the bare root, and no source file spells a /go link that
// ends in a slash.
test('no link to /go ends in a slash: crossSiteHref emits the bare root and no source spells one', () => {
  for (const target of TARGETS) {
    assert.equal(crossSiteHref(target, '/'), `/go/${target}`);
    assert.equal(crossSiteHref(target, ''), `/go/${target}`);
    assert.equal(crossSiteHref(target, '/tickets'), `/go/${target}/tickets`);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mdx?)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        // Comments may name the forbidden spelling (deploy-env.ts explains it); only code counts.
        const text = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
        // A quote or backtick closing right after the slash, or a template placeholder before it.
        if (/\/go\/(?:nos|saoc|\$\{[^}]*\})\/(?=['"`)\s])/.test(text)) offenders.push(path.relative(root, full));
      }
    }
  };
  for (const dir of ['app', 'components', 'lib']) walk(path.join(root, dir));
  assert.deepEqual(offenders, []);
});
