// Regression test: media kit files are served only to a verified admin who holds
// view-admin-dashboard (Brad 2026-12-05, "Put behind sign-in"). No session gets 401, a signed-in
// non-admin 403, an admin without the capability 403 (no roles claim, empty roles, door-staff),
// manager and owner get the bytes; the files are no longer under public/.
// The route runs with the REAL session check and capability gate (see real-gate-loader.mjs);
// only the cookie store and Firebase verification are stubbed, so the token's claims decide.
//   node --test scripts/checks/regressions/media-kit-admin-only.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { ROLE_CASES, ROOT, loadModule, sessionStubs } from './real-gate-loader.mjs';

process.chdir(ROOT); // lib/media-kit-file.ts resolves its root from the cwd, as the server does
const KNOWN_FILE = ['saoc', 'mark', 'saoc-mark-colour.png'];

// `token`: a role-shaped admin token, null for no cookie, an Error for an invalid cookie.
function loadRoute(token) {
  return loadModule('app/api/admin/media-kit/[...path]/route.ts', sessionStubs(token));
}

// The token a refusal reason maps to under the real getAdminSession().
function sessionFor(reason) {
  const admin = ROLE_CASES.manager;
  return {
    'no-session': null,
    'invalid-session': new Error('bad cookie'),
    'no-claim': { ...admin, admin: false },
    'email-unverified': { ...admin, email_verified: false },
    'not-allowlisted': { ...admin, email: 'stranger@example.org' },
  }[reason];
}

const call = (route, segments) =>
  route.GET(new Request('https://saoc.co.za/api/admin/media-kit/x'), { params: Promise.resolve({ path: segments }) });

test('no session: 401, and no file bytes', async () => {
  for (const reason of ['no-session', 'invalid-session']) {
    const res = await call(loadRoute(sessionFor(reason)), KNOWN_FILE);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('content-type')?.startsWith('image/'), false);
  }
});

test('signed in but not an admin: 403', async () => {
  for (const reason of ['no-claim', 'email-unverified', 'not-allowlisted']) {
    assert.equal((await call(loadRoute(sessionFor(reason)), KNOWN_FILE)).status, 403);
  }
});

test('admin gets the file, uncacheable, with the right type', async () => {
  const res = await call(loadRoute(ROLE_CASES.manager), KNOWN_FILE);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length, Number(res.headers.get('content-length')));
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
});

test('signed-in admin without view-admin-dashboard (no roles, empty roles, door-staff): 403, no bytes', async () => {
  for (const name of ['noRolesClaim', 'emptyRoles', 'doorStaff']) {
    const res = await call(loadRoute(ROLE_CASES[name]), KNOWN_FILE);
    assert.equal(res.status, 403, name);
    assert.equal(res.headers.get('content-type')?.startsWith('image/'), false, name);
  }
});

test('manager and owner admins get the file', async () => {
  for (const name of ['manager', 'owner']) assert.equal((await call(loadRoute(ROLE_CASES[name]), KNOWN_FILE)).status, 200, name);
});

test('admin: traversal, hidden, unknown type and missing files are 404', async () => {
  const route = loadRoute(ROLE_CASES.manager);
  const bad = [
    ['..', '..', 'package.json'],
    ['saoc', '..', '..', 'package.json'],
    ['.hidden.png'],
    ['saoc', 'mark', 'a\\b.png'],
    ['saoc', 'mark', 'saoc-mark-colour.txt'],
    ['saoc', 'mark', 'missing.png'],
    [],
  ];
  for (const segments of bad) assert.equal((await call(route, segments)).status, 404, segments.join('/'));
});

test('files are out of public/ and the manifest names only the gated route', () => {
  assert.equal(existsSync(path.join(ROOT, 'public', 'downloads', 'media-kit')), false);
  assert.equal(existsSync(path.join(ROOT, 'private', 'media-kit', ...KNOWN_FILE)), true);
  const manifest = readFileSync(path.join(ROOT, 'lib', 'data', 'media-kit-manifest.json'), 'utf8');
  assert.equal(manifest.includes('/downloads/media-kit/'), false);
  assert.equal(manifest.includes('/api/admin/media-kit/'), true);
});
