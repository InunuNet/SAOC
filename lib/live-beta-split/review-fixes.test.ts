// Live/beta split F3 - independent pins for the three review fixes (test author, not the dev).
//   (a) admin write guard: only the request's OWN environment origins pass; driven through the REAL
//       POST handler of app/api/admin/session/route.ts (the guard runs first, so an allowed origin
//       falls through to the body check and answers 400 "idToken is required" with no Firestore,
//       Firebase or network access; a refused one answers 403).
//   (b) exempt paths: host-narrowed in proxy.ts (table hosts, www, platform names pass; anything
//       malformed, foreign, empty or absent is 401).
//   (c) the vendor-registration and supporter-registration mail-link builders carry no default
//       origin: the links in the mail follow the origin the caller passes.
// Run: pnpm exec tsx --test lib/live-beta-split/review-fixes.test.ts

import assert from 'node:assert/strict';
import test from 'node:test';

import { NextRequest } from 'next/server';

import { proxy } from '../../proxy';
import type { SupporterRegistrationHandlerDeps } from '../supporter-registration-handler';

const SITE_HOST_BETA = 'beta.saoc.co.za';
const SITE_HOST_LIVE = 'saoc.co.za';
const SITE_HOST_NOS = 'nos.saoc.co.za';
const SITE_HOST_BETA_NOS = 'beta-nos.saoc.co.za';
const SITE_HOST_WWW = 'www.saoc.co.za';

const PLATFORM_HOST = 'saoc-prod-1.europe-west4.run.app';
const HOSTED_HOST = 'saoc-prod--saoc-webapp.europe-west4.hosted.app';
const LIVE_HOSTS = ['saoc.co.za', 'nos.saoc.co.za'] as const;
const BETA_HOSTS = ['beta.saoc.co.za', 'beta-nos.saoc.co.za'] as const;
const TABLE_HOSTS = [...LIVE_HOSTS, ...BETA_HOSTS] as const;
const ORIGIN_OF = (host: string) => `https://${host}`;
const EXEMPT = [
  '/api/tickets/itn',
  '/api/tickets/ozow-itn',
  '/api/vendors/stand-payment/payfast-itn',
  '/api/vendors/stand-payment/ozow-itn',
  '/api/revalidate',
  '/api/admin/reconcile-orders',
] as const;

const FAKE_WALL_USER = 'fake-wall-user-not-a-secret';
const FAKE_WALL_PASSWORD = 'fake-wall-password-not-a-secret';
const FAKE_TOKEN_KEY = 'fake-vendor-link-key-not-real-0123456789abcdef';

const ENV_KEYS = [
  'NODE_ENV',
  'SITE_PUBLIC_LAUNCH',
  'BETA_BASIC_AUTH_USER',
  'BETA_BASIC_AUTH_PASSWORD',
  'K_SERVICE',
  'VENDOR_STAND_PAYMENT_TOKEN_SECRET',
  'SAOC_APP_SECRETS',
  'SAOC_PAYMENT_SECRETS',
] as const;

async function withEnv<T>(overrides: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const mutable = process.env as Record<string, string | undefined>;
  const saved = ENV_KEYS.map((key) => [key, mutable[key]] as const);
  for (const key of ENV_KEYS) delete mutable[key];
  const wanted: Record<string, string | undefined> = {
    NODE_ENV: 'production',
    K_SERVICE: 'saoc-prod',
    BETA_BASIC_AUTH_USER: FAKE_WALL_USER,
    BETA_BASIC_AUTH_PASSWORD: FAKE_WALL_PASSWORD,
    VENDOR_STAND_PAYMENT_TOKEN_SECRET: FAKE_TOKEN_KEY,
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

// ------------------------------------------------------------------ (a) admin write guard

async function adminSessionPost(host: string | null, headers: Record<string, string>): Promise<number> {
  const { POST } = await import('../../app/api/admin/session/route');
  const all: Record<string, string> = { 'content-type': 'text/plain', ...headers };
  if (host !== null) all.host = host;
  const request = new NextRequest(`https://${host ?? 'unset.invalid'}/api/admin/session`, {
    method: 'POST',
    headers: all,
    body: '{}',
  });
  return (await POST(request)).status;
}

const GUARD_PASSED = 400; // the route's own "idToken is required" answer: the guard let it through
const GUARD_REFUSED = 403;

test('admin guard via the real session route: each host accepts exactly its own environment origins', async () => {
  await withEnv({}, async () => {
    const envOf = (host: string) => (BETA_HOSTS as readonly string[]).includes(host) ? BETA_HOSTS : LIVE_HOSTS;
    for (const host of TABLE_HOSTS) {
      for (const originHost of TABLE_HOSTS) {
        const own = (envOf(host) as readonly string[]).includes(originHost);
        const status = await adminSessionPost(host, { origin: ORIGIN_OF(originHost) });
        assert.equal(status, own ? GUARD_PASSED : GUARD_REFUSED, `Host ${host} Origin ${originHost}`);
      }
    }
  });
});

test('admin guard via the real session route: unknown hosts accept no origin, even a table origin', async () => {
  await withEnv({}, async () => {
    for (const host of ['evil.example', PLATFORM_HOST, HOSTED_HOST, 'beta.saoc.co.za.evil.example']) {
      for (const originHost of TABLE_HOSTS) {
        assert.equal(await adminSessionPost(host, { origin: ORIGIN_OF(originHost) }), GUARD_REFUSED, `Host ${host} Origin ${originHost}`);
      }
    }
    // A platform Host that carries a public forwarded host takes that host's environment only.
    assert.equal(await adminSessionPost(PLATFORM_HOST, { 'x-forwarded-host': 'beta.saoc.co.za', origin: 'https://beta-nos.saoc.co.za' }), GUARD_PASSED);
    assert.equal(await adminSessionPost(PLATFORM_HOST, { 'x-forwarded-host': 'beta.saoc.co.za', origin: `https://${SITE_HOST_LIVE}` }), GUARD_REFUSED);
    // A forged forwarded host that disagrees with Host is unknown: nothing passes.
    assert.equal(await adminSessionPost('saoc.co.za', { 'x-forwarded-host': 'beta.saoc.co.za', origin: `https://${SITE_HOST_LIVE}` }), GUARD_REFUSED);
    assert.equal(await adminSessionPost('saoc.co.za', { 'x-forwarded-host': 'beta.saoc.co.za', origin: `https://${SITE_HOST_BETA}` }), GUARD_REFUSED);
  });
});

test('admin guard via the real session route: look-alike origins, null and Sec-Fetch-Site rules', async () => {
  await withEnv({}, async () => {
    for (const host of TABLE_HOSTS) {
      const own = ORIGIN_OF(host);
      for (const origin of [`${own}.evil.example`, `http://${host}`, `${own}:8443`, `${own}/`, 'null', 'https://evil.example', `https://x${host}`, `https://${SITE_HOST_WWW}`]) {
        assert.equal(await adminSessionPost(host, { origin }), GUARD_REFUSED, `Host ${host} Origin ${origin}`);
      }
      // Sec-Fetch-Site wins when the browser sends it.
      assert.equal(await adminSessionPost(host, { 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' }), GUARD_PASSED);
      for (const fetchSite of ['same-site', 'cross-site', 'none']) {
        assert.equal(await adminSessionPost(host, { 'sec-fetch-site': fetchSite, origin: own }), GUARD_REFUSED, fetchSite);
      }
    }
  });
});

test('admin guard: a state-changing request with neither Origin nor Sec-Fetch-Site passes the guard (documented non-browser rule)', async () => {
  // The brief said "refused as before"; the code at HEAD (and at c154717e) lets it through to the
  // route's own auth, by design (lib/admin-request-guard.ts comment: non-browser clients are not a
  // CSRF vector and still need a valid session). Pinned as it is, so a change is a conscious one.
  await withEnv({}, async () => {
    for (const host of TABLE_HOSTS) assert.equal(await adminSessionPost(host, {}), GUARD_PASSED, host);
    // Unknown host and no headers: the guard has no origin to judge, same rule.
    assert.equal(await adminSessionPost('evil.example', {}), GUARD_PASSED);
  });
});

// ------------------------------------------------------------------ (b) exempt-path hosts

function exemptRequest(path: string, headers: Record<string, string | undefined>, method = 'POST', auth?: string): NextRequest {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) if (value !== undefined) clean[key] = value;
  if (auth) clean.authorization = auth;
  return new NextRequest(`https://i.invalid${path}`, { method, headers: clean });
}

const passes = (r: Response) => r.status === 200 && r.headers.get('location') === null && r.headers.get('www-authenticate') === null;
const refused = (r: Response) => r.status === 401;

test('exempt paths pass for every table host, www and a platform Host with no forwarded host (wall closed, no credentials)', async () => {
  for (const flag of [undefined, 'true']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const path of EXEMPT) {
        for (const host of [...TABLE_HOSTS, 'www.saoc.co.za', PLATFORM_HOST, HOSTED_HOST]) {
          for (const method of ['POST', 'GET']) {
            const r = await proxy(exemptRequest(path, { host }, method));
            assert.ok(passes(r), `${method} ${path} Host ${host} launch=${flag} -> ${r.status} ${r.headers.get('location') ?? ''}`);
          }
        }
        // Platform Host with a public forwarded host also passes.
        for (const forwarded of TABLE_HOSTS) {
          assert.ok(passes(await proxy(exemptRequest(path, { host: PLATFORM_HOST, 'x-forwarded-host': forwarded }))), `${path} ${PLATFORM_HOST} via ${forwarded}`);
        }
      }
    });
  }
});

test('exempt paths answer 401 for a foreign host, a malformed host, an empty forwarded host and no host', async () => {
  const bad: Array<[string, Record<string, string | undefined>]> = [
    ['foreign host', { host: 'evil.example' }],
    ['look-alike suffix', { host: 'saoc.co.za.evil.example' }],
    ['look-alike prefix', { host: 'evilsaoc.co.za' }],
    ['malformed host (space)', { host: 'saoc co.za' }],
    ['malformed host (slash)', { host: 'saoc.co.za/evil' }],
    ['malformed host (userinfo)', { host: 'a@saoc.co.za' }],
    ['malformed host (double dot)', { host: 'saoc..co.za' }],
    ['malformed host (backslash)', { host: 'saoc.co.za\\evil' }],
    ['empty host', { host: '' }],
    ['no host header', {}],
    ['empty forwarded host', { host: 'saoc.co.za', 'x-forwarded-host': '' }],
    ['empty forwarded host on a platform Host', { host: PLATFORM_HOST, 'x-forwarded-host': '' }],
    ['forwarded list with a blank entry', { host: PLATFORM_HOST, 'x-forwarded-host': 'saoc.co.za,' }],
    ['forwarded list with a foreign entry', { host: PLATFORM_HOST, 'x-forwarded-host': 'saoc.co.za, evil.example' }],
    ['forwarded foreign host behind a platform Host', { host: PLATFORM_HOST, 'x-forwarded-host': 'evil.example' }],
    ['malformed forwarded host', { host: PLATFORM_HOST, 'x-forwarded-host': 'bad host!' }],
    ['look-alike platform suffix', { host: 'x.run.app.evil.example' }],
    ['bare platform suffix label', { host: 'runapp' }],
  ];
  const creds = `Basic ${Buffer.from(`${FAKE_WALL_USER}:${FAKE_WALL_PASSWORD}`).toString('base64')}`;
  for (const flag of [undefined, 'true']) {
    await withEnv({ SITE_PUBLIC_LAUNCH: flag }, async () => {
      for (const path of EXEMPT) {
        for (const [label, headers] of bad) {
          const plain = await proxy(exemptRequest(path, headers));
          assert.ok(refused(plain), `${label} on ${path} launch=${flag} -> ${plain.status}`);
          // Valid wall credentials never rescue a bad host on an exempt path.
          const withCreds = await proxy(exemptRequest(path, headers, 'POST', creds));
          assert.ok(refused(withCreds), `${label} with credentials on ${path} launch=${flag} -> ${withCreds.status}`);
        }
      }
    });
  }
});

// ------------------------------------------------------------------ (c) mail-link builders

function hostsIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>)\\]+/g)].map((match) => new URL(match[0]).host);
}

async function vendorConfirmationLink(env: 'live' | 'beta' | undefined): Promise<string | undefined> {
  const { sendVendorRegistrationConfirmationEmail } = await import('../vendor-registration-confirmation');
  const sent: Array<{ react: { props: { photoUploadUrl?: string } } }> = [];
  const mailer = {
    send: async (args: unknown) => {
      sent.push(args as (typeof sent)[number]); // test double records the one argument it is given
    },
  };
  // env is required by the type; the missing case is exercised on purpose.
  const input = {
    businessName: 'Test Orchids',
    contactPersonName: 'Test Person',
    contactEmail: 'vendor@example.com',
    vendorSubmissionId: 'sub-123',
    env,
  } as unknown as Parameters<typeof sendVendorRegistrationConfirmationEmail>[0];
  await sendVendorRegistrationConfirmationEmail(input, { mailer });
  assert.equal(sent.length, 1);
  return sent[0].react.props.photoUploadUrl;
}

test('vendor registration confirmation: the photo link carries exactly the origin passed, beta or live', async () => {
  await withEnv({}, async () => {
    for (const [env, origin, host] of [
      ['beta', `https://${SITE_HOST_BETA_NOS}`, 'beta-nos.saoc.co.za'],
      ['live', `https://${SITE_HOST_NOS}`, 'nos.saoc.co.za'],
    ] as const) {
      const link = await vendorConfirmationLink(env);
      assert.ok(link, `no photo link for ${origin}`);
      assert.deepEqual(hostsIn(link), [host], link);
      assert.ok(link.startsWith(origin), link);
    }
  });
});

test('vendor registration confirmation: with no origin it never falls back to a live host', async () => {
  await withEnv({}, async () => {
    let link: string | undefined;
    let threw = false;
    try {
      link = await vendorConfirmationLink(undefined);
    } catch {
      threw = true;
    }
    if (!threw && link !== undefined) {
      for (const host of hostsIn(link)) assert.ok(!(LIVE_HOSTS as readonly string[]).includes(host), `fell back to live host ${host} in ${link}`);
      assert.ok(!link.startsWith(`https://${SITE_HOST_NOS}`) && !link.startsWith(`https://${SITE_HOST_LIVE}`), link);
    }
  });
});

interface SupporterOutcome {
  status: number;
  confirmUrls: string[];
  emailErrors: number;
}

async function supporterRegistration(nosOrigin: string | undefined): Promise<SupporterOutcome> {
  const { handleSupporterRegistration } = await import('../supporter-registration-handler');
  const confirmUrls: string[] = [];
  let emailErrors = 0;
  const now = new Date('2026-09-01T00:00:00Z');
  const base = {
    now,
    source: 'website-registration-form',
    rateLimitKey: 'supporter-register-ip:203.0.113.77',
    getPriorAttempts: () => [],
    recordAttempt: () => {},
    findByEmail: async () => null,
    getLastConfirmationSentAt: () => null,
    recordConfirmationSent: () => {},
    write: async () => ({ id: 'reg-1' }),
    refreshConsent: async () => {},
    mintConfirmToken: () => ({ token: 'tok-abc', expiresAt: now }),
    sendConfirmationEmail: async (input: { confirmUrl: string }) => {
      confirmUrls.push(input.confirmUrl);
    },
    onEmailError: () => {
      emailErrors += 1;
    },
  };
  const deps = (nosOrigin === undefined ? base : { ...base, nosOrigin }) as unknown as SupporterRegistrationHandlerDeps; // missing nosOrigin exercised on purpose
  const result = await handleSupporterRegistration(
    { email: 'link-check@example.com', firstName: 'Link', consentMarketing: true },
    deps,
  );
  return { status: result.status, confirmUrls, emailErrors };
}

test('supporter registration: the confirmation link carries exactly the origin passed, beta or live', async () => {
  await withEnv({}, async () => {
    for (const [origin, host] of [
      ['https://beta-nos.saoc.co.za', 'beta-nos.saoc.co.za'],
      [`https://${SITE_HOST_NOS}`, 'nos.saoc.co.za'],
    ] as const) {
      const outcome = await supporterRegistration(origin);
      assert.equal(outcome.status, 201);
      assert.equal(outcome.confirmUrls.length, 1, origin);
      assert.deepEqual(hostsIn(outcome.confirmUrls[0]), [host], outcome.confirmUrls[0]);
      assert.equal(outcome.confirmUrls[0], `${origin}/api/supporters/confirm?token=tok-abc`);
    }
  });
});

test('supporter registration: with no origin no link is built, and never one on a live host', async () => {
  await withEnv({}, async () => {
    const outcome = await supporterRegistration(undefined);
    for (const url of outcome.confirmUrls) {
      for (const host of hostsIn(url)) assert.ok(!(LIVE_HOSTS as readonly string[]).includes(host), `fell back to live host ${host}`);
    }
    assert.equal(outcome.confirmUrls.length, 0, 'a link was built without an origin');
    assert.equal(outcome.emailErrors, 1, 'the missing origin must surface through onEmailError, not vanish');
  });
});

// ------------------------------------------------------------------ (d) www: one effective public host

const MEMBERS = '/members?x=1';
const WWW_TARGET = `https://${SITE_HOST_LIVE}/members?x=1`;

test('www redirect decides one effective public host: apex+www mixes are unknown (401, no Location)', async () => {
  await withEnv({}, async () => {
    const rows: Array<[string, Record<string, string>]> = [
      ['Host apex + XFH www', { host: 'saoc.co.za', 'x-forwarded-host': 'www.saoc.co.za' }],
      ['Host www + XFH apex', { host: 'www.saoc.co.za', 'x-forwarded-host': 'saoc.co.za' }],
    ];
    for (const [label, headers] of rows) {
      const r = await proxy(exemptRequest(MEMBERS, headers, 'GET'));
      assert.equal(r.status, 401, label);
      assert.equal(r.headers.get('location'), null, label);
    }
  });
});

test('www redirect: 308 to the apex when www is the one effective host, however it arrives', async () => {
  await withEnv({}, async () => {
    const rows: Array<[string, Record<string, string>]> = [
      ['Host www + XFH www', { host: 'www.saoc.co.za', 'x-forwarded-host': 'www.saoc.co.za' }],
      ['platform Host + XFH www', { host: PLATFORM_HOST, 'x-forwarded-host': 'www.saoc.co.za' }],
      ['Host www alone', { host: 'www.saoc.co.za' }],
    ];
    for (const [label, headers] of rows) {
      const r = await proxy(exemptRequest(MEMBERS, headers, 'GET'));
      assert.equal(r.status, 308, label);
      assert.equal(r.headers.get('location'), WWW_TARGET, label);
    }
    // Platform Host + XFH apex is the apex, not www: no 308 and no Location.
    const apex = await proxy(exemptRequest(MEMBERS, { host: PLATFORM_HOST, 'x-forwarded-host': 'saoc.co.za' }, 'GET'));
    assert.notEqual(apex.status, 308);
    assert.equal(apex.headers.get('location'), null);
  });
});

test('exempt webhook paths with a comma-listed forwarded host are 401, on a table Host and a platform Host', async () => {
  await withEnv({}, async () => {
    for (const path of EXEMPT) {
      for (const host of ['saoc.co.za', PLATFORM_HOST]) {
        const r = await proxy(exemptRequest(path, { host, 'x-forwarded-host': 'a,b' }));
        assert.equal(r.status, 401, `${host} ${path}`);
      }
    }
  });
});
