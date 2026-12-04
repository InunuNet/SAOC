import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { isSameSiteAdminRequest, refuseCrossSiteAdminRequest } from './admin-request-guard';

const SITE_HOST_BETA = 'beta.saoc.co.za';
const SITE_HOST_LIVE = 'saoc.co.za';
const SITE_HOST_NOS = 'nos.saoc.co.za';
const SITE_HOST_WWW = 'www.saoc.co.za';

const SAOC = `https://${SITE_HOST_LIVE}`;
const NOS = `https://${SITE_HOST_NOS}`;
const ADMIN_API_DIR = path.join(process.cwd(), 'app', 'api', 'admin');
// Authenticated by a bearer secret and called by Cloud Scheduler: no browser headers.
const SERVER_TO_SERVER_ROUTES = new Set(['reconcile-orders/route.ts']);
const UNGUARDED_ROUTES = new Set<string>();

function withEnv(env: Record<string, string>, run: () => void): void {
  const keys = ['NODE_ENV', 'NEXT_PUBLIC_SAOC_SITE_URL', 'NEXT_PUBLIC_NOS_SITE_URL'];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  const mutable = process.env as Record<string, string | undefined>;
  for (const key of keys) delete mutable[key];
  Object.assign(mutable, env);
  try {
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete mutable[key];
      else mutable[key] = value;
    }
  }
}

function post(headers: Record<string, string>, method = 'POST', host = 'saoc.co.za'): Request {
  return new Request(`https://${host}/api/admin/tickets/comp`, { method, headers: { ...headers, host } });
}

const PROD = { NODE_ENV: 'production', NEXT_PUBLIC_SAOC_SITE_URL: SAOC, NEXT_PUBLIC_NOS_SITE_URL: NOS };
const DEV = { NODE_ENV: 'development' };

test('production: same-origin Sec-Fetch-Site passes on both site hosts', () => {
  withEnv(PROD, () => {
    assert.equal(isSameSiteAdminRequest(post({ 'sec-fetch-site': 'same-origin' })), true);
    assert.equal(
      isSameSiteAdminRequest(post({ 'sec-fetch-site': 'same-origin', origin: NOS })),
      true,
    );
  });
});

test('production: a sibling-subdomain Origin is refused with 403 Forbidden', async () => {
  await withEnvAsync(PROD, async () => {
    const request = post({ origin: 'https://old.saoc.co.za', 'sec-fetch-site': 'same-site' });
    const refused = refuseCrossSiteAdminRequest(request);
    assert.equal(refused?.status, 403);
    assert.deepEqual(await refused?.json(), { error: 'Forbidden' });
    assert.equal(isSameSiteAdminRequest(post({ origin: 'https://old.saoc.co.za' })), false);
  });
});

test('production: a text/plain cross-site POST is refused', () => {
  withEnv(PROD, () => {
    const request = post({
      'content-type': 'text/plain',
      'sec-fetch-site': 'cross-site',
      origin: 'https://evil.example',
    });
    assert.equal(isSameSiteAdminRequest(request), false);
    assert.equal(isSameSiteAdminRequest(post({ 'sec-fetch-site': 'same-site' })), false);
  });
});

test('production: without Sec-Fetch-Site the configured origins pass, other origins are refused', () => {
  withEnv(PROD, () => {
    assert.equal(isSameSiteAdminRequest(post({ origin: SAOC })), true);
    assert.equal(isSameSiteAdminRequest(post({ origin: NOS })), true);
    assert.equal(isSameSiteAdminRequest(post({ origin: 'null' })), false);
    assert.equal(isSameSiteAdminRequest(post({ origin: 'http://localhost:3002' })), false);
    assert.equal(
      isSameSiteAdminRequest(post({ 'content-type': 'text/plain', origin: 'https://evil.example' })),
      false,
    );
  });
});

const HOST_ORIGINS: Record<string, [string, string]> = {
  'saoc.co.za': [`https://${SITE_HOST_LIVE}`, `https://${SITE_HOST_NOS}`],
  'nos.saoc.co.za': [`https://${SITE_HOST_LIVE}`, `https://${SITE_HOST_NOS}`],
  'beta.saoc.co.za': [`https://${SITE_HOST_BETA}`, 'https://beta-nos.saoc.co.za'],
  'beta-nos.saoc.co.za': [`https://${SITE_HOST_BETA}`, 'https://beta-nos.saoc.co.za'],
};
const ALL_ORIGINS = [
  `https://${SITE_HOST_LIVE}`,
  `https://${SITE_HOST_NOS}`,
  `https://${SITE_HOST_BETA}`,
  'https://beta-nos.saoc.co.za',
];

test('production: each host allows exactly its own environment origins (4 hosts x 4 origins)', () => {
  withEnv(PROD, () => {
    for (const [host, own] of Object.entries(HOST_ORIGINS)) {
      for (const origin of ALL_ORIGINS) {
        assert.equal(
          isSameSiteAdminRequest(post({ origin }, 'POST', host)),
          own.includes(origin),
          `${host} <- ${origin}`,
        );
      }
    }
  });
});

test('production: a live-host write with a beta Origin and the reverse are refused', () => {
  withEnv(PROD, () => {
    assert.equal(
      isSameSiteAdminRequest(post({ origin: `https://${SITE_HOST_BETA}`, 'sec-fetch-site': 'same-site' })),
      false,
    );
    assert.equal(
      isSameSiteAdminRequest(post({ origin: `https://${SITE_HOST_LIVE}` }, 'POST', 'beta.saoc.co.za')),
      false,
    );
  });
});

test('production: www, a sibling and plain http are refused on every host', () => {
  withEnv(PROD, () => {
    for (const host of Object.keys(HOST_ORIGINS)) {
      for (const origin of [`https://${SITE_HOST_WWW}`, 'https://old.saoc.co.za', `http://${SITE_HOST_LIVE}`]) {
        assert.equal(isSameSiteAdminRequest(post({ origin }, 'POST', host)), false, `${host} <- ${origin}`);
      }
    }
  });
});

test('production: an unknown host allows no Origin at all', () => {
  withEnv(PROD, () => {
    for (const host of ['evil.example', 'saoc-prod-1.europe-west4.run.app']) {
      for (const origin of ALL_ORIGINS) {
        assert.equal(isSameSiteAdminRequest(post({ origin }, 'POST', host)), false, `${host} <- ${origin}`);
      }
    }
  });
});

test('production: a write with no Origin and no Sec-Fetch-Site still passes as a non-browser client', () => {
  withEnv(PROD, () => {
    for (const host of Object.keys(HOST_ORIGINS)) {
      assert.equal(isSameSiteAdminRequest(post({}, 'POST', host)), true, host);
    }
  });
});

test('production: a request with neither Sec-Fetch-Site nor Origin is a non-browser client and passes the guard', () => {
  withEnv(PROD, () => {
    assert.equal(isSameSiteAdminRequest(post({})), true);
    assert.equal(refuseCrossSiteAdminRequest(post({})), null);
  });
});

test('PUT and DELETE are guarded; GET is not', () => {
  withEnv(PROD, () => {
    assert.equal(isSameSiteAdminRequest(post({ origin: 'https://evil.example' }, 'PUT')), false);
    assert.equal(isSameSiteAdminRequest(post({ origin: 'https://evil.example' }, 'DELETE')), false);
    assert.equal(isSameSiteAdminRequest(post({}, 'GET')), true);
  });
});

test('development: localhost and nos.localhost on any port pass; a foreign origin does not', () => {
  withEnv(DEV, () => {
    const local = (headers: Record<string, string>) => post(headers, 'POST', 'localhost:3002');
    assert.equal(isSameSiteAdminRequest(local({ origin: 'http://localhost:3002' })), true);
    assert.equal(isSameSiteAdminRequest(local({ origin: 'http://nos.localhost:3002' })), true);
    assert.equal(isSameSiteAdminRequest(local({ origin: 'http://localhost:3333' })), true);
    assert.equal(isSameSiteAdminRequest(local({ 'sec-fetch-site': 'same-origin' })), true);
    assert.equal(isSameSiteAdminRequest(local({ origin: 'http://evil.localhost.example' })), false);
    assert.equal(isSameSiteAdminRequest(local({ origin: 'https://evil.example' })), false);
    assert.equal(isSameSiteAdminRequest(local({ origin: `https://${SITE_HOST_LIVE}` })), false);
  });
});

test('development: a host outside the table (preview host) allows no Origin', () => {
  withEnv(DEV, () => {
    const own = new Request('http://dev.saoc.example/api/admin/checkin', {
      method: 'POST',
      headers: { origin: 'http://dev.saoc.example', host: 'dev.saoc.example' },
    });
    assert.equal(isSameSiteAdminRequest(own), false);
  });
});

async function withEnvAsync(env: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const keys = ['NODE_ENV', 'NEXT_PUBLIC_SAOC_SITE_URL', 'NEXT_PUBLIC_NOS_SITE_URL'];
  const saved = keys.map((key) => [key, process.env[key]] as const);
  const mutable = process.env as Record<string, string | undefined>;
  for (const key of keys) delete mutable[key];
  Object.assign(mutable, env);
  try {
    await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete mutable[key];
      else mutable[key] = value;
    }
  }
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory() ? routeFiles(full) : entry === 'route.ts' ? [full] : [];
  });
}

test('every state-changing admin route calls the guard, except the server-to-server route', () => {
  const missing: string[] = [];
  for (const file of routeFiles(ADMIN_API_DIR)) {
    const relative = path.relative(ADMIN_API_DIR, file).split(path.sep).join('/');
    if (SERVER_TO_SERVER_ROUTES.has(relative) || UNGUARDED_ROUTES.has(relative)) continue;
    const source = readFileSync(file, 'utf8');
    const changesState = /export async function (POST|PUT|PATCH|DELETE)\b/.test(source);
    if (changesState && !source.includes('refuseCrossSiteAdminRequest(')) missing.push(relative);
  }
  assert.deepEqual(missing, []);
});

const SESSION_URL = `https://${SITE_HOST_LIVE}/api/admin/session`;
const session = (headers: Record<string, string>, method: string): Request =>
  new Request(SESSION_URL, { method, headers });

test('session POST and DELETE: cross-site, same-site and text/plain are refused', () => {
  withEnv(PROD, () => {
    for (const method of ['POST', 'DELETE']) {
      const crossSiteHeaders: Record<string, string>[] = [
        { origin: 'https://old.saoc.co.za' },
        { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
        { 'sec-fetch-site': 'same-site', origin: 'https://old.saoc.co.za' },
        { 'content-type': 'text/plain', 'sec-fetch-site': 'same-site' },
        { 'content-type': 'text/plain', origin: 'https://evil.example' },
        { origin: 'null' },
      ];
      for (const headers of crossSiteHeaders) {
        assert.equal(refuseCrossSiteAdminRequest(session(headers, method))?.status, 403);
      }
    }
  });
});

test('session POST and DELETE: a header-less request passes the guard and meets the normal auth', () => {
  withEnv(PROD, () => {
    for (const method of ['POST', 'DELETE']) {
      assert.equal(refuseCrossSiteAdminRequest(session({}, method)), null);
    }
  });
});

test('session POST and DELETE: same-origin passes on both production hosts', () => {
  withEnv(PROD, () => {
    for (const method of ['POST', 'DELETE']) {
      for (const origin of [SAOC, NOS]) {
        assert.equal(refuseCrossSiteAdminRequest(session({ origin }, method)), null);
        assert.equal(
          refuseCrossSiteAdminRequest(session({ 'sec-fetch-site': 'same-origin', origin }, method)),
          null,
        );
      }
    }
  });
});

test('session POST and DELETE: same-origin passes on both localhost dev hosts', () => {
  withEnv(DEV, () => {
    for (const method of ['POST', 'DELETE']) {
      for (const origin of ['http://localhost:3002', 'http://nos.localhost:3002']) {
        const request = new Request('http://localhost:3002/api/admin/session', {
          method,
          headers: { origin },
        });
        assert.equal(refuseCrossSiteAdminRequest(request), null);
      }
    }
  });
});

test('the session route calls the same guard in POST and DELETE', () => {
  const source = readFileSync(path.join(ADMIN_API_DIR, 'session', 'route.ts'), 'utf8');
  assert.equal(source.split('refuseCrossSiteAdminRequest(request)').length - 1, 2);
});
