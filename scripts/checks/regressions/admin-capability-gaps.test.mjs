// Regression test: admin paths that once let any `admin: true` session in without a capability.
// A no-roles admin and a door-staff admin are denied; manager (view-admin-dashboard) is allowed.
//   - lib/media-kit-gate.ts requireMediaKitAccess (the two /media-kit pages)
//   - POST /api/events/submit (admin-only, writes a Sanity draft)
//   - GET /api/admin/whoami stays session-only on purpose (own identity only), pinned here.
// Modules are transpiled in memory with every dependency stubbed; no SDK, network or secrets.
//   node --test scripts/checks/regressions/admin-capability-gaps.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TOKEN = { uid: 'u1', email: 'a@saoc.test', admin: true };
const ROLES = {
  noRoles: [],
  doorStaff: ['scan-checkin', 'lookup-booking-ref'],
  manager: ['view-admin-dashboard', 'scan-checkin'],
};

function loadModule(relative, stubs) {
  const source = readFileSync(path.join(ROOT, relative), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  const resolve = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `Unapproved module: ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(
    code,
    { module: loaded, exports: loaded.exports, require: resolve, Response, String, Object, Promise, encodeURIComponent, crypto: { randomUUID: () => 'uuid' }, console },
    { filename: relative, timeout: 5000 },
  );
  return loaded.exports;
}

const gateFor = (granted, asked) => ({
  adminHasCapability: async (_token, capability) => (asked.push(capability), granted.includes(capability)),
});

// ---- media kit pages ----
async function runMediaKitGate(session, granted) {
  const asked = [];
  const outcome = [];
  const gate = loadModule('lib/media-kit-gate.ts', {
    'next/navigation': {
      redirect: (url) => { outcome.push(`redirect:${url}`); throw new Error('NEXT_REDIRECT'); },
      notFound: () => { outcome.push('notFound'); throw new Error('NEXT_NOT_FOUND'); },
    },
    './admin-auth': { getAdminSession: async () => session },
    './admin-capability-gate': gateFor(granted, asked),
    './safe-next-path': { safeNextPath: (p) => p },
  });
  try {
    await gate.requireMediaKitAccess('/media-kit');
    outcome.push('allow');
  } catch (error) {
    assert.match(String(error.message), /NEXT_/);
  }
  return { outcome, asked };
}

test('media kit pages: no-roles and door-staff admins get notFound, manager is allowed', async () => {
  const session = { ok: true, decodedToken: TOKEN };
  for (const granted of [ROLES.noRoles, ROLES.doorStaff]) {
    const { outcome, asked } = await runMediaKitGate(session, granted);
    assert.deepEqual(outcome, ['notFound']);
    assert.deepEqual(asked, ['view-admin-dashboard']);
  }
  assert.deepEqual((await runMediaKitGate(session, ROLES.manager)).outcome, ['allow']);
});

test('media kit pages: signed out is still sent to sign in, before any capability check', async () => {
  const { outcome, asked } = await runMediaKitGate({ ok: false, reason: 'no-session' }, ROLES.manager);
  assert.deepEqual(outcome, ['redirect:/admin/login?next=%2Fmedia-kit']);
  assert.deepEqual(asked, []);
});

// ---- POST /api/events/submit ----
function loadEventsSubmit(granted, asked) {
  const created = [];
  const route = loadModule('app/api/events/submit/route.ts', {
    '@/lib/secrets': { getSecret: () => 'sanity-token' },
    'next/server': {
      NextRequest: class {},
      NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) },
    },
    '@/lib/request-guards': {
      isDeclaredLengthWithinLimit: () => true,
      readJsonBodyWithinLimit: async () => ({ ok: true, value: { title: 'Show' } }),
    },
    'firebase-admin/auth': { getAuth: () => ({ verifyIdToken: async () => TOKEN }) },
    '@sanity/client': { createClient: () => ({ createIfNotExists: async (doc) => created.push(doc) }) },
    '@/lib/admin-auth': { classifyRefusal: () => {}, isAdminToken: () => true },
    '@/lib/admin-capability-gate': gateFor(granted, asked),
    '@/lib/client-ip': { rateLimitKeyFromHeaders: () => 'ip' },
    '@/lib/form-env': { formEnvOfRequest: () => ({ env: 'live', deployEnv: 'live' }), unknownEnvironmentResponse: () => new Response('x', { status: 400 }) },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    '@/lib/event-submission-guard': {
      buildEventSlug: () => 'slug',
      hostSocietyExists: async () => true,
      trimEventText: (b) => ({ title: b.title, venue: 'v', description: 'd' }),
      validateEventSubmission: () => ({ ok: true }),
    },
    '@/lib/newsletter-rate-limit': { consumeRateLimit: () => ({ allowed: true }) },
    '@/lib/newsletter-rate-store': { createAttemptStore: () => ({}), scopeAttemptsToRequest: () => ({}) },
    '@/lib/public-form-rate-limit': { PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS: 5, PUBLIC_FORM_RATE_LIMIT_WINDOW_MS: 1000 },
    '@/lib/confirmation-email': { deliverConfirmationEmailAfterCommit: async () => {} },
    '@/lib/event-submission-admin-notice': { sendEventSubmissionAdminNotice: async () => {} },
    '@/lib/safe-log': { logFailureSafely: () => {} },
    '@/sanity/env': { projectId: 'p', dataset: 'd', apiVersion: 'v' },
  });
  return { route, created };
}
const submitRequest = { headers: new Headers({ authorization: 'Bearer t' }) };

test('events submit: no-roles and door-staff admins get 403 and nothing is written', async () => {
  for (const granted of [ROLES.noRoles, ROLES.doorStaff]) {
    const asked = [];
    const { route, created } = loadEventsSubmit(granted, asked);
    const response = await route.POST(submitRequest);
    assert.equal(response.status, 403);
    assert.deepEqual(asked, ['view-admin-dashboard']);
    assert.equal(created.length, 0);
  }
});

test('events submit: manager is allowed and the draft is created', async () => {
  const { route, created } = loadEventsSubmit(ROLES.manager, []);
  const response = await route.POST(submitRequest);
  assert.equal(response.status, 201);
  assert.equal(created.length, 1);
});

test('events submit: no bearer token is still 401 before any capability check', async () => {
  const asked = [];
  const { route } = loadEventsSubmit(ROLES.manager, asked);
  assert.equal((await route.POST({ headers: new Headers() })).status, 401);
  assert.deepEqual(asked, []);
});

// ---- whoami: deliberately session-only ----
test('whoami: a signed-in admin with no roles still gets admin:true, own email only, no capability check', async () => {
  const route = loadModule('app/api/admin/whoami/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) } },
    '@/lib/admin-auth': { getAdminSession: async () => ({ ok: true, decodedToken: { ...TOKEN, roles: {} } }) },
  });
  const response = await route.GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { admin: true, email: 'a@saoc.test' });
  const signedOut = loadModule('app/api/admin/whoami/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) } },
    '@/lib/admin-auth': { getAdminSession: async () => ({ ok: false, reason: 'no-session' }) },
  });
  assert.deepEqual(await (await signedOut.GET()).json(), { admin: false });
  const source = readFileSync(path.join(ROOT, 'app/api/admin/whoami/route.ts'), 'utf8');
  assert.equal(source.includes('admin-capability-gate'), false, 'whoami must not import the capability gate');
});
