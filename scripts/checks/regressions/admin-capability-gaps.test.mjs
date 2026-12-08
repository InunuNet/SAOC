// Regression test: admin paths that once let any `admin: true` session in without a capability.
// Each path is driven with role-shaped tokens and the REAL gate (lib/admin-capability-gate.ts ->
// lib/admin-auth.ts hasCapability -> lib/admin-roles.ts); only I/O at the edge is stubbed (see
// real-gate-loader.mjs). Denied: no roles claim, empty roles, door-staff. Allowed: manager, owner.
//   - lib/media-kit-gate.ts requireMediaKitAccess (the two /media-kit pages)
//   - POST /api/events/submit (admin-only, writes a Sanity draft)
//   - GET /api/admin/whoami stays session-only on purpose (own identity only), pinned here.
//   node --test scripts/checks/regressions/admin-capability-gaps.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ROLE_CASES, ROOT, loadModule, sessionStubs } from './real-gate-loader.mjs';

const DENIED = ['noRolesClaim', 'emptyRoles', 'doorStaff'];
const ALLOWED = ['manager', 'owner'];

// ---- media kit pages ----
async function runMediaKitGate(token) {
  const outcome = [];
  const gate = loadModule('lib/media-kit-gate.ts', {
    ...sessionStubs(token),
    'next/navigation': {
      redirect: (url) => { outcome.push(`redirect:${url}`); throw new Error('NEXT_REDIRECT'); },
      notFound: () => { outcome.push('notFound'); throw new Error('NEXT_NOT_FOUND'); },
    },
    './safe-next-path': { safeNextPath: (p) => p },
  });
  try {
    await gate.requireMediaKitAccess('/media-kit');
    outcome.push('allow');
  } catch (error) {
    assert.match(String(error.message), /NEXT_/);
  }
  return outcome;
}

test('media kit pages: no-roles, empty-roles and door-staff admins get notFound', async () => {
  for (const name of DENIED) assert.deepEqual(await runMediaKitGate(ROLE_CASES[name]), ['notFound'], name);
});

test('media kit pages: manager and owner are allowed', async () => {
  for (const name of ALLOWED) assert.deepEqual(await runMediaKitGate(ROLE_CASES[name]), ['allow'], name);
});

test('media kit pages: signed out is still sent to sign in', async () => {
  assert.deepEqual(await runMediaKitGate(null), ['redirect:/admin/login?next=%2Fmedia-kit']);
});

// ---- POST /api/events/submit ----
function loadEventsSubmit(token) {
  const created = [];
  const route = loadModule('app/api/events/submit/route.ts', {
    ...sessionStubs(token),
    '@/lib/secrets': { getSecret: (name) => (name === 'ADMIN_EMAIL_ALLOWLIST' ? 'staff@example.org' : 'sanity-token') },
    'next/server': {
      NextRequest: class {},
      NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) },
    },
    '@/lib/request-guards': {
      isDeclaredLengthWithinLimit: () => true,
      readJsonBodyWithinLimit: async () => ({ ok: true, value: { title: 'Show' } }),
    },
    '@sanity/client': { createClient: () => ({ createIfNotExists: async (doc) => created.push(doc) }) },
    '@/lib/client-ip': { rateLimitKeyFromHeaders: () => 'ip', rateLimitKeyOrUnknown: () => 'ip' },
    '@/lib/form-env': { formEnvOfRequest: () => ({ env: 'live', deployEnv: 'live' }), unknownEnvironmentResponse: () => new Response('x', { status: 400 }) },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    '@/lib/event-submission-guard': {
      buildEventSlug: () => 'slug',
      hostSocietyExists: async () => true,
      trimEventText: (b) => ({ title: b.title, venue: 'v', description: 'd' }),
      validateEventSubmission: () => ({ ok: true }),
    },
    '@/lib/newsletter-rate-limit': { consumeRateLimit: () => ({ allowed: true }) },
    '@/lib/durable-rate-limit': { consumeDurableRateLimit: async () => ({ state: 'allowed' }) },
    '@/lib/newsletter-rate-store': { createAttemptStore: () => ({}), scopeAttemptsToRequest: () => ({}) },
    '@/lib/public-form-rate-limit': { PUBLIC_FORM_RATE_LIMIT_MAX_ATTEMPTS: 5, PUBLIC_FORM_RATE_LIMIT_WINDOW_MS: 1000 },
    '@/lib/confirmation-email': { deliverConfirmationEmailAfterCommit: async () => {} },
    '@/lib/event-submission-admin-notice': { sendEventSubmissionAdminNotice: async () => {} },
    '@/lib/safe-log': { logFailureSafely: () => {} },
    '@/sanity/env': { projectId: 'p', dataset: 'd', apiVersion: 'v' },
  }, { crypto: { randomUUID: () => 'uuid' } });
  return { route, created };
}
const submitRequest = { headers: new Headers({ authorization: 'Bearer t' }) };

test('events submit: no-roles, empty-roles and door-staff admins get 403 and nothing is written', async () => {
  for (const name of DENIED) {
    const { route, created } = loadEventsSubmit(ROLE_CASES[name]);
    assert.equal((await route.POST(submitRequest)).status, 403, name);
    assert.equal(created.length, 0, name);
  }
});

test('events submit: manager and owner are allowed and the draft is created', async () => {
  for (const name of ALLOWED) {
    const { route, created } = loadEventsSubmit(ROLE_CASES[name]);
    assert.equal((await route.POST(submitRequest)).status, 201, name);
    assert.equal(created.length, 1, name);
  }
});

test('events submit: no bearer token is still 401', async () => {
  const { route } = loadEventsSubmit(ROLE_CASES.manager);
  assert.equal((await route.POST({ headers: new Headers() })).status, 401);
});

// ---- whoami: deliberately session-only ----
test('whoami: a signed-in admin with no roles still gets admin:true and own email, only', async () => {
  const whoami = (token) => loadModule('app/api/admin/whoami/route.ts', {
    ...sessionStubs(token),
    'next/server': { NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) } },
  });
  for (const name of ['noRolesClaim', 'emptyRoles', 'doorStaff', 'manager']) {
    const response = await whoami(ROLE_CASES[name]).GET();
    assert.equal(response.status, 200, name);
    assert.deepEqual(await response.json(), { admin: true, email: 'staff@example.org' }, name);
  }
  assert.deepEqual(await (await whoami(null).GET()).json(), { admin: false });
  const source = readFileSync(path.join(ROOT, 'app/api/admin/whoami/route.ts'), 'utf8');
  assert.equal(source.includes('admin-capability-gate'), false, 'whoami must not import the capability gate');
});
