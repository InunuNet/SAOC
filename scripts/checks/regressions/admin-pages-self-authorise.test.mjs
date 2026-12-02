// Regression test: every /admin shell page authorises itself instead of relying on the layout
// alone (launch audit B1). Static scan of each page.tsx, plus the guard's behaviour with its
// dependencies stubbed in memory; no SDK, network or secrets are touched.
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

function findPages(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return findPages(full);
    return entry.name === 'page.tsx' ? [full] : [];
  });
}

const REQUIRED_CAPABILITY = {
  'vendors/page.tsx': 'review-vendor-applications',
  'vendors/applications/page.tsx': 'review-vendor-applications',
  'payments/page.tsx': 'manage-payment-settings',
  'door/page.tsx': 'scan-checkin',
};

test('every admin shell page calls requireAdminPage( or getAdminSession(', () => {
  const pages = findPages(SHELL);
  assert.ok(pages.length >= 9, `expected the admin pages, found ${pages.length}`);
  for (const page of pages) {
    const source = readFileSync(page, 'utf8');
    const rel = path.relative(ROOT, page);
    assert.ok(/requireAdminPage\(|getAdminSession\(/.test(source), `${rel} does not authorise itself`);
  }
});

test('the four privileged pages call requireAdminPage with their capability, first', () => {
  for (const [file, capability] of Object.entries(REQUIRED_CAPABILITY)) {
    const source = readFileSync(path.join(SHELL, file), 'utf8');
    const call = `await requireAdminPage('${capability}');`;
    assert.ok(source.includes(call), `${file} must call ${call}`);
    const body = source.slice(source.indexOf('export default async function'));
    const firstStatement = body.slice(body.indexOf('{') + 1).trimStart();
    assert.ok(firstStatement.startsWith(call), `${file}: the guard must be the first statement`);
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
    { module: loaded, exports: loaded.exports, require: resolve, Error },
    { filename: 'lib/admin-page-guard.ts', timeout: 5000 },
  );
  return loaded.exports.requireAdminPage;
}

test('guard: no session redirects to login without asking for a capability', async () => {
  const asked = [];
  const guard = loadGuard({ session: { ok: false }, granted: [], asked });
  await assert.rejects(guard('scan-checkin'), /REDIRECT:\/admin\/login/);
  assert.deepEqual(asked, []);
});

test('guard: a session without the capability is sent to /admin', async () => {
  const asked = [];
  const session = { ok: true, decodedToken: { uid: 'door' } };
  const guard = loadGuard({ session, granted: ['scan-checkin'], asked });
  await assert.rejects(guard('review-vendor-applications'), /REDIRECT:\/admin$/);
  assert.deepEqual(asked, ['review-vendor-applications']);
});

test('guard: a session with the capability passes', async () => {
  const session = { ok: true, decodedToken: { uid: 'owner' } };
  const guard = loadGuard({ session, granted: ['manage-payment-settings'], asked: [] });
  await guard('manage-payment-settings');
});
