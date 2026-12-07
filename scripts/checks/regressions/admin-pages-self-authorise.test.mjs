// Regression test: every /admin shell page authorises itself instead of relying on the layout
// alone (launch audit B1). Static scan of each page.tsx, plus the guard's decision function and
// behaviour with its dependencies stubbed in memory; no SDK, network or secrets are touched.
//   node --test scripts/checks/regressions/admin-pages-self-authorise.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SHELL = path.join(ROOT, 'app', 'admin', '(shell)');

// Every admin shell page and the capability it must demand. `null` means a signed-in session
// only. A page missing from this map fails the test, so a new page cannot ship unguarded.
const PAGE_CAPABILITY = {
  'page.tsx': 'view-admin-dashboard',
  'settings/page.tsx': null,
  'tickets/page.tsx': 'search-buyers',
  'newsletter/page.tsx': 'export-buyer-data',
  'vendors/page.tsx': 'review-vendor-applications',
  'vendors/applications/page.tsx': 'review-vendor-applications',
  'payments/page.tsx': 'manage-payment-settings',
  'door/page.tsx': 'scan-checkin',
  'plant-entries/page.tsx': 'view-plant-entries',
};
// Pages that predate the helper and check session plus capability inline; the first await must
// still be that check and the capability must still be named.
const INLINE_GUARDED = { 'vendors/[id]/page.tsx': 'review-vendor-applications' };

function findPages(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return findPages(full);
    return entry.name === 'page.tsx' ? [full] : [];
  });
}

const toPosix = (file) => path.relative(SHELL, file).split(path.sep).join('/');

// The page component's body: everything after the `{` that closes its parameter list.
function componentBody(source) {
  const start = source.indexOf('export default async function');
  assert.ok(start >= 0, 'page has no default async component');
  const paramsEnd = source.indexOf('{', source.indexOf(')', start));
  return source.slice(paramsEnd + 1);
}

// The first `await ...;` statement; any fetch or Promise.all before the guard would show here.
const firstAwait = (body) => /await[^;]*;/.exec(body)?.[0] ?? '';

test('every admin shell page is in the capability map', () => {
  const pages = findPages(SHELL).map(toPosix).sort();
  const known = [...Object.keys(PAGE_CAPABILITY), ...Object.keys(INLINE_GUARDED)].sort();
  assert.deepEqual(pages, known, 'a page is missing from (or extra in) the capability map');
});

test('each page guards with its exact capability as the first await', () => {
  for (const [file, capability] of Object.entries(PAGE_CAPABILITY)) {
    const body = componentBody(readFileSync(path.join(SHELL, file), 'utf8'));
    const argument = capability === null ? '' : `'${capability}'`;
    const first = firstAwait(body);
    assert.ok(
      first.endsWith(`await requireAdminPage(${argument});`),
      `${file}: first await must be requireAdminPage(${argument}), found: ${first}`,
    );
  }
  for (const [file, capability] of Object.entries(INLINE_GUARDED)) {
    const source = readFileSync(path.join(SHELL, file), 'utf8');
    assert.ok(firstAwait(componentBody(source)).includes('getAdminSession()'), `${file}: session first`);
    assert.ok(source.includes(`'${capability}'`), `${file} must still name ${capability}`);
  }
});

// Loads the real lib/admin-page-guard.ts, lib/admin-auth.ts, lib/admin-roles.ts and
// lib/admin-capability-gate.ts, so capability resolution is the production logic. Only the
// outer edges are stubbed: the cookie, Firebase verification, the allowlist secret, the Sanity
// show-window lookup and Next's redirect/notFound.
const ADMIN_EMAIL = 'staff@example.test';

function loadGuard({ token, adminPath = null }) {
  const stubs = {
    'next/navigation': {
      redirect: (target) => {
        throw new Error(`REDIRECT:${target}`);
      },
      notFound: () => {
        throw new Error('NOT_FOUND');
      },
    },
    'next/headers': {
      cookies: async () => ({ get: () => (token ? { value: 'cookie' } : undefined) }),
      // The proxy's requested-path header, read on the signed-out redirect only.
      headers: async () => new Headers(adminPath === null ? {} : { 'x-saoc-admin-path': adminPath }),
    },
    'firebase-admin/auth': { getAuth: () => ({ verifySessionCookie: async () => token }) },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    '@/lib/secrets': { getSecret: () => ADMIN_EMAIL },
    '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => () => null },
    // The door-testing switch reads the request and Firestore; stubbed at that boundary, switch OFF,
    // so a door-staff or no-roles account is decided by the production role table alone.
    '@/lib/checkin-testing/request': { checkinTestingOnForCapability: async () => false },
  };
  // admin-auth.ts imports these two relatively; same stubs as their alias spellings.
  stubs['./firebase-admin'] = stubs['@/lib/firebase-admin'];
  stubs['./secrets'] = stubs['@/lib/secrets'];
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const code = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const loaded = { exports: {} };
    cache.set(file, loaded);
    const resolve = (name) => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      const local = name.startsWith('@/') ? name.slice(2) : name.startsWith('./') ? `lib/${name.slice(2)}` : null;
      assert.ok(local, `Unapproved module: ${name}`);
      return load(path.join(ROOT, `${local}.ts`));
    };
    vm.runInNewContext(
      code,
      { module: loaded, exports: loaded.exports, require: resolve, Error, Promise, console: { info() {}, warn() {} } },
      { filename: file, timeout: 5000 },
    );
    return loaded.exports;
  };
  return load(path.join(ROOT, 'lib', 'admin-page-guard.ts'));
}

const adminToken = (roles) => ({
  uid: 'staff',
  admin: true,
  email: ADMIN_EMAIL,
  email_verified: true,
  ...(roles === undefined ? {} : { roles }),
});
const NO_ROLES = adminToken();
const DOOR_STAFF = adminToken({ '*': ['door-staff'] });
const OWNER = adminToken({ '*': ['owner'] });

test('decision: login, allow, door and not-found, and never a redirect that can loop', () => {
  const { decideAdminPageOutcome } = loadGuard({ token: OWNER });
  const decide = (input) => decideAdminPageOutcome({ requested: 'search-buyers', ...input });
  assert.equal(decide({ signedIn: false, allowed: false, canScanCheckin: false }), 'login');
  assert.equal(decide({ signedIn: true, allowed: true, canScanCheckin: false }), 'allow');
  assert.equal(decide({ signedIn: true, allowed: false, canScanCheckin: true }), 'door');
  assert.equal(decide({ signedIn: true, allowed: false, canScanCheckin: false }), 'not-found');
  assert.equal(
    decide({ signedIn: true, allowed: false, canScanCheckin: true, requested: 'scan-checkin' }),
    'not-found',
  );
});

test('decision: exhaustive, no input reaches a redirect to a page that denies it', () => {
  const { decideAdminPageOutcome } = loadGuard({ token: OWNER });
  const capabilities = [undefined, 'scan-checkin', 'view-admin-dashboard', 'search-buyers'];
  for (const requested of capabilities) {
    for (const allowed of [true, false]) {
      for (const canScanCheckin of [true, false]) {
        const outcome = decideAdminPageOutcome({ signedIn: true, allowed, canScanCheckin, requested });
        if (outcome === 'door') {
          assert.ok(canScanCheckin && requested !== 'scan-checkin', 'door redirect needs scan-checkin');
        }
      }
    }
  }
});

test('guard: no session redirects to login', async () => {
  const { requireAdminPage } = loadGuard({ token: null });
  await assert.rejects(requireAdminPage('scan-checkin'), /^Error: REDIRECT:\/admin\/login$/);
});

test('guard: an expired session on the door keeps next=/admin/door; a spoofed path does not', async () => {
  const door = loadGuard({ token: null, adminPath: '/admin/door' });
  await assert.rejects(
    door.requireAdminPage('scan-checkin'),
    /^Error: REDIRECT:\/admin\/login\?next=%2Fadmin%2Fdoor$/,
  );
  const spoofed = loadGuard({ token: null, adminPath: '//evil.example/admin/door' });
  await assert.rejects(spoofed.requireAdminPage('scan-checkin'), /^Error: REDIRECT:\/admin\/login$/);
});

test('guard: door-staff denied the dashboard or buyers go to /admin/door, never /admin', async () => {
  const { requireAdminPage } = loadGuard({ token: DOOR_STAFF });
  await assert.rejects(requireAdminPage('view-admin-dashboard'), /REDIRECT:\/admin\/door$/);
  await assert.rejects(requireAdminPage('search-buyers'), /REDIRECT:\/admin\/door$/);
  await assert.rejects(requireAdminPage('review-vendor-applications'), /REDIRECT:\/admin\/door$/);
  await requireAdminPage('scan-checkin');
});

test('guard: an admin who cannot scan, or is denied the door itself, gets a 404', async () => {
  const noScan = loadGuard({ token: adminToken({ '*': [] }) });
  await assert.rejects(noScan.requireAdminPage('review-vendor-applications'), /NOT_FOUND/);
  await assert.rejects(noScan.requireAdminPage('scan-checkin'), /NOT_FOUND/);
});

test('guard: a no-roles admin is DENIED vendors and payments (strict, as their layouts are)', async () => {
  const { requireAdminPage } = loadGuard({ token: NO_ROLES });
  for (const capability of ['review-vendor-applications', 'manage-payment-settings']) {
    // No legacy fallback: a no-roles admin cannot scan either, so there is no door to redirect to
    // and the denial is a 404 on the page itself.
    await assert.rejects(requireAdminPage(capability), /NOT_FOUND/, capability);
  }
});

test('guard: a no-roles admin is denied every capability page, the door and dashboard included', async () => {
  const { requireAdminPage } = loadGuard({ token: NO_ROLES });
  for (const capability of ['scan-checkin', 'search-buyers', 'export-buyer-data', 'view-admin-dashboard']) {
    await assert.rejects(requireAdminPage(capability), /NOT_FOUND/, capability);
  }
});

test('guard: a no-roles admin still passes a session-only page that names no capability', async () => {
  const { requireAdminPage } = loadGuard({ token: NO_ROLES });
  assert.equal((await requireAdminPage()).decodedToken, NO_ROLES);
});

test('guard: owner passes every capability, and a session-only page needs no capability', async () => {
  const { requireAdminPage } = loadGuard({ token: OWNER });
  for (const capability of ['review-vendor-applications', 'manage-payment-settings', 'search-buyers']) {
    assert.equal((await requireAdminPage(capability)).decodedToken, OWNER);
  }
  assert.equal((await loadGuard({ token: DOOR_STAFF }).requireAdminPage()).decodedToken, DOOR_STAFF);
});

test('newsletter: a no-roles admin is denied the page, and the unsubscribe control is strict', async () => {
  const guard = loadGuard({ token: NO_ROLES });
  await assert.rejects(guard.requireAdminPage('export-buyer-data'), /NOT_FOUND/);
  assert.equal(await guard.strictCapabilityAllowed(NO_ROLES, 'export-buyer-data'), false);
  const owner = loadGuard({ token: OWNER });
  assert.equal(await owner.strictCapabilityAllowed(OWNER, 'export-buyer-data'), true);
  const page = readFileSync(path.join(SHELL, 'newsletter', 'page.tsx'), 'utf8');
  assert.match(page, /canManage = await strictCapabilityAllowed\(session\.decodedToken, 'export-buyer-data'\)/);
  assert.match(page, /canManage=\{canManage\}/);
});
