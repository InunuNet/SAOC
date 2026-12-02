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

function loadGuard({ session, granted, asked }) {
  const source = readFileSync(path.join(ROOT, 'lib', 'admin-page-guard.ts'), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const stubs = {
    'next/navigation': {
      redirect: (target) => {
        throw new Error(`REDIRECT:${target}`);
      },
      notFound: () => {
        throw new Error('NOT_FOUND');
      },
    },
    '@/lib/admin-auth': { getAdminSession: async () => session },
    '@/lib/admin-capability-gate': {
      adminHasCapability: async (_token, capability) => {
        asked.push(capability);
        return granted.includes(capability);
      },
    },
  };
  const loaded = { exports: {} };
  const resolve = (name) => {
    assert.ok(Object.hasOwn(stubs, name), `Unapproved module: ${name}`);
    return stubs[name];
  };
  vm.runInNewContext(
    code,
    { module: loaded, exports: loaded.exports, require: resolve, Error, Promise },
    { filename: 'lib/admin-page-guard.ts', timeout: 5000 },
  );
  return loaded.exports;
}

const SIGNED_IN = { ok: true, decodedToken: { uid: 'staff' } };

test('decision: login, allow, door and not-found, and never a redirect that can loop', () => {
  const { decideAdminPageOutcome } = loadGuard({ session: SIGNED_IN, granted: [], asked: [] });
  const decide = (input) => decideAdminPageOutcome({ requested: 'search-buyers', ...input });
  assert.equal(decide({ signedIn: false, allowed: false, canScanCheckin: false }), 'login');
  assert.equal(decide({ signedIn: true, allowed: true, canScanCheckin: false }), 'allow');
  assert.equal(decide({ signedIn: true, allowed: false, canScanCheckin: true }), 'door');
  assert.equal(decide({ signedIn: true, allowed: false, canScanCheckin: false }), 'not-found');
  // Door denied: sending them to the door again would loop, so it is a 404.
  assert.equal(
    decide({ signedIn: true, allowed: false, canScanCheckin: true, requested: 'scan-checkin' }),
    'not-found',
  );
});

test('decision: exhaustive, no input reaches a redirect to a page that denies it', () => {
  const { decideAdminPageOutcome } = loadGuard({ session: SIGNED_IN, granted: [], asked: [] });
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

test('guard: no session redirects to login without asking for a capability', async () => {
  const asked = [];
  const { requireAdminPage } = loadGuard({ session: { ok: false }, granted: [], asked });
  await assert.rejects(requireAdminPage('scan-checkin'), /REDIRECT:\/admin\/login/);
  assert.deepEqual(asked, []);
});

test('guard: door-staff denied the dashboard go to /admin/door, never /admin', async () => {
  const asked = [];
  const { requireAdminPage } = loadGuard({ session: SIGNED_IN, granted: ['scan-checkin'], asked });
  await assert.rejects(requireAdminPage('view-admin-dashboard'), /REDIRECT:\/admin\/door$/);
  await assert.rejects(requireAdminPage('search-buyers'), /REDIRECT:\/admin\/door$/);
});

test('guard: a role with no scan-checkin, or denied the door itself, gets a 404', async () => {
  const noScan = loadGuard({ session: SIGNED_IN, granted: [], asked: [] });
  await assert.rejects(noScan.requireAdminPage('review-vendor-applications'), /NOT_FOUND/);
  const doorOnly = loadGuard({ session: SIGNED_IN, granted: [], asked: [] });
  await assert.rejects(doorOnly.requireAdminPage('scan-checkin'), /NOT_FOUND/);
});

test('guard: a granted capability returns the session; no capability needs only a session', async () => {
  const { requireAdminPage } = loadGuard({ session: SIGNED_IN, granted: ['manage-payment-settings'], asked: [] });
  assert.equal(await requireAdminPage('manage-payment-settings'), SIGNED_IN);
  const asked = [];
  const sessionOnly = loadGuard({ session: SIGNED_IN, granted: [], asked });
  assert.equal(await sessionOnly.requireAdminPage(), SIGNED_IN);
  assert.deepEqual(asked, []);
});
