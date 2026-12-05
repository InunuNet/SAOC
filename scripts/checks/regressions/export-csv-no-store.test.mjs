// Regression test: the authenticated admin ticket CSV export carries attendee names and emails,
// so its 200 response must be `Cache-Control: no-store`. The route is transpiled in memory with
// its dependencies stubbed; no SDK, network or secrets are touched.
//   node --test scripts/checks/regressions/export-csv-no-store.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ROUTE = 'app/api/admin/export-csv/route.ts';

// lib/deploy-env.ts and lib/admin-ticket-status.ts are pure (no imports, no I/O): loaded for real.
function loadPureModule(file) {
  const code = ts.transpileModule(readFileSync(path.join(ROOT, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, Object, String, Array, Set, Map }, { timeout: 5000 });
  return mod.exports;
}
const REQUEST = { headers: new Headers() };

function loadRoute(session) {
  const db = { collection: () => ({ get: async () => ({ docs: [] }) }) };
  const stubs = {
    'firebase-admin/firestore': { getFirestore: () => db },
    '@/lib/admin-auth': { getAdminSession: async () => session },
    '@/lib/admin-capability-gate': { adminHasCapability: async () => true },
    '@/lib/csv-field': { csvField: (value) => value, CSV_BYTE_ORDER_MARK: '\uFEFF' },
    '@/lib/admin-format': { formatAdminDateTime: (value) => String(value) },
    '@/lib/deploy-env': loadPureModule('lib/deploy-env.ts'),
    '@/lib/admin-ticket-status': loadPureModule('lib/admin-ticket-status.ts'),
    // Order lookup is Firestore I/O; the stub finds no verdicts and keeps the stored status.
    '@/lib/admin-ticket-status-server': {
      fetchOrderVerdicts: async () => new Map(),
      displayStatusForTicket: (data) => ({ state: data.status, label: data.status, reason: null }),
    },
    // Reads the request headers, so it is stubbed as the environment under test.
    '@/lib/request-deploy-env': { hostContextOfHeaders: () => ({ env: 'live', site: 'saoc' }) },
    '@/lib/firebase-admin': { initAdmin: () => ({}) },
    '@/lib/registration': { formatDietary: (r) => r.dietary === 'Other' && r.dietaryOther ? `Other: ${r.dietaryOther}` : (r.dietary ?? '') },
  };
  const source = readFileSync(path.join(ROOT, ROUTE), 'utf8');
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
    { module: loaded, exports: loaded.exports, require: resolve, Response, String },
    { filename: ROUTE, timeout: 5000 },
  );
  return loaded.exports;
}

test('authenticated CSV export response is Cache-Control: no-store', async () => {
  const { GET } = loadRoute({ ok: true, decodedToken: { uid: 'staff' } });
  const response = await GET(REQUEST);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Content-Disposition') ?? '', /^attachment/);
});
