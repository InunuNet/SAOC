// Live/beta split F3 - the REAL robots and sitemap route functions per environment (test author).
// Run: pnpm exec tsx --test lib/live-beta-split/robots-sitemap-env.test.ts
// next/headers needs a request scope, so Next's own async storages are entered with a request-type
// store carrying constructed headers. Next reads globalThis.AsyncLocalStorage at module load, so the
// global is installed first and every Next import below is dynamic. The sitemap for a KNOWN host
// fetches from Sanity over the network and is not invoked; an unknown host returns before any fetch.

import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';

const SITE_HOST_LIVE = 'saoc.co.za';
const SITE_HOST_NOS = 'nos.saoc.co.za';

(globalThis as unknown as { AsyncLocalStorage: unknown }).AsyncLocalStorage = AsyncLocalStorage;

const PLATFORM_HOST = 'saoc-prod-1.europe-west4.run.app';
const LIVE_HOSTS = ['saoc.co.za', 'nos.saoc.co.za'] as const;
const BETA_HOSTS = ['beta.saoc.co.za', 'beta.nos.saoc.co.za'] as const;
const DISALLOW_ALL = [{ userAgent: '*', disallow: '/' }];

async function withEnv<T>(overrides: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const mutable = process.env as Record<string, string | undefined>;
  const keys = ['NODE_ENV', 'SITE_PUBLIC_LAUNCH', 'K_SERVICE'];
  const saved = keys.map((key) => [key, mutable[key]] as const);
  for (const key of keys) delete mutable[key];
  for (const [key, value] of Object.entries({ NODE_ENV: 'production', K_SERVICE: 'saoc-prod', ...overrides })) {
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

async function inRequestScope<T>(headers: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const { workAsyncStorage } = await import('next/dist/server/app-render/work-async-storage.external');
  const { workUnitAsyncStorage } = await import('next/dist/server/app-render/work-unit-async-storage.external');
  const store = { type: 'request', phase: 'render', headers: new Headers(headers) } as unknown as Parameters<typeof workUnitAsyncStorage.run>[0];
  const work = { route: '/robots.txt' } as unknown as Parameters<typeof workAsyncStorage.run>[0];
  return workAsyncStorage.run(work, () => workUnitAsyncStorage.run(store, run));
}

async function robotsFor(headers: Record<string, string>) {
  const { default: robots } = await import('../../app/robots');
  return inRequestScope(headers, () => robots());
}

function rulesOf(result: Awaited<ReturnType<typeof robotsFor>>) {
  return Array.isArray(result.rules) ? result.rules : [result.rules];
}

test('robots: beta disallows everything, with or without launch, and lists no sitemap', async () => {
  for (const flag of [undefined, 'true']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const host of BETA_HOSTS) {
        const r = await robotsFor({ host: PLATFORM_HOST, 'x-forwarded-host': host });
        assert.deepEqual(rulesOf(r), DISALLOW_ALL, `${host} launch=${flag}`);
        assert.equal(r.sitemap, undefined);
      }
    });
  }
});

test('robots: live is disallow-all until the exact flag, then allows and lists its own live-origin sitemap', async () => {
  for (const flag of [undefined, 'TRUE', '1', 'true ']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const host of LIVE_HOSTS) {
        const r = await robotsFor({ host: PLATFORM_HOST, 'x-forwarded-host': host });
        assert.deepEqual(rulesOf(r), DISALLOW_ALL, `${host} flag=${flag}`);
      }
    });
  }
  await withEnv({ SITE_PUBLIC_LAUNCH: 'true' }, async () => {
    const saoc = await robotsFor({ host: PLATFORM_HOST, 'x-forwarded-host': 'saoc.co.za' });
    assert.equal(saoc.sitemap, `https://${SITE_HOST_LIVE}/sitemap.xml`);
    assert.deepEqual(rulesOf(saoc)[0], {
      userAgent: '*',
      allow: '/',
      disallow: ['/admin', '/api', '/studio', '/og'],
    });
    const nos = await robotsFor({ host: PLATFORM_HOST, 'x-forwarded-host': 'nos.saoc.co.za' });
    assert.equal(nos.sitemap, `https://${SITE_HOST_NOS}/sitemap.xml`);
    // Launch on live does not open beta.
    const beta = await robotsFor({ host: PLATFORM_HOST, 'x-forwarded-host': 'beta.nos.saoc.co.za' });
    assert.deepEqual(rulesOf(beta), DISALLOW_ALL);
  });
});

test('robots and sitemap: an unknown host lists nothing', async () => {
  const { default: sitemap } = await import('../../app/sitemap');
  await withEnv({ SITE_PUBLIC_LAUNCH: 'true' }, async () => {
    const unknownHostRequests: Array<Record<string, string>> = [
      { host: 'evil.example' },
      { host: PLATFORM_HOST },
      { host: PLATFORM_HOST, 'x-forwarded-host': 'evil.example' },
      { host: 'beta.saoc.co.za', 'x-forwarded-host': 'saoc.co.za' },
      { host: 'saoc.co.za', 'x-forwarded-host': 'saoc.co.za, beta.saoc.co.za' },
    ];
    for (const headers of unknownHostRequests) {
      const r = await robotsFor(headers);
      assert.deepEqual(rulesOf(r), DISALLOW_ALL, JSON.stringify(headers));
      assert.equal(r.sitemap, undefined);
      assert.deepEqual(await inRequestScope(headers, () => sitemap()), [], JSON.stringify(headers));
    }
  });
});
