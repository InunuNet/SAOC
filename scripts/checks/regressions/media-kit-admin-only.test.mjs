// Regression test: media kit files are served only to a verified admin (Brad 2026-12-05, "Put
// behind sign-in"). No session gets 401, a signed-in non-admin 403, an admin gets the bytes; the
// files are no longer under public/, and nothing the browser receives names a public URL.
// The route is transpiled in memory with the session stubbed; no SDK, network or secrets.
//   node --test scripts/checks/regressions/media-kit-admin-only.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
process.chdir(ROOT); // lib/media-kit-file.ts resolves its root from the cwd, as the server does
const nodeRequire = createRequire(import.meta.url);
const KNOWN_FILE = ['saoc', 'mark', 'saoc-mark-colour.png'];

function loadModule(relative, stubs, cache = new Map()) {
  if (cache.has(relative)) return cache.get(relative).exports;
  const source = readFileSync(path.join(ROOT, relative), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const loaded = { exports: {} };
  cache.set(relative, loaded);
  const resolve = (name) => {
    if (Object.hasOwn(stubs, name)) return stubs[name];
    if (name === '@/lib/media-kit-file') return loadModule('lib/media-kit-file.ts', stubs, cache);
    assert.ok(name.startsWith('node:'), `Unapproved module: ${name}`);
    return nodeRequire(name);
  };
  vm.runInNewContext(
    code,
    { module: loaded, exports: loaded.exports, require: resolve, Response, String, Object, Promise, process },
    { filename: relative, timeout: 5000 },
  );
  return loaded.exports;
}

// `granted` lists the capabilities the admin holds; the default is the manager-level one the route asks for.
function loadRoute(session, granted = ['view-admin-dashboard']) {
  return loadModule('app/api/admin/media-kit/[...path]/route.ts', {
    '@/lib/admin-auth': { getAdminSession: async () => session },
    '@/lib/admin-capability-gate': { adminHasCapability: async (_token, capability) => granted.includes(capability) },
  });
}

const call = (route, segments) =>
  route.GET(new Request('https://saoc.co.za/api/admin/media-kit/x'), { params: Promise.resolve({ path: segments }) });

test('no session: 401, and no file bytes', async () => {
  for (const reason of ['no-session', 'invalid-session']) {
    const res = await call(loadRoute({ ok: false, reason }), KNOWN_FILE);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('content-type')?.startsWith('image/'), false);
  }
});

test('signed in but not an admin: 403', async () => {
  for (const reason of ['no-claim', 'email-unverified', 'not-allowlisted']) {
    assert.equal((await call(loadRoute({ ok: false, reason }), KNOWN_FILE)).status, 403);
  }
});

test('admin gets the file, uncacheable, with the right type', async () => {
  const res = await call(loadRoute({ ok: true, decodedToken: { uid: 'a' } }), KNOWN_FILE);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length, Number(res.headers.get('content-length')));
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
});

test('signed-in admin without view-admin-dashboard (no roles, door-staff): 403, no bytes', async () => {
  const session = { ok: true, decodedToken: { uid: 'a' } };
  for (const granted of [[], ['scan-checkin', 'lookup-booking-ref']]) {
    const res = await call(loadRoute(session, granted), KNOWN_FILE);
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('content-type')?.startsWith('image/'), false);
  }
});

test('admin: traversal, hidden, unknown type and missing files are 404', async () => {
  const route = loadRoute({ ok: true, decodedToken: { uid: 'a' } });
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
