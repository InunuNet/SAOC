// A vendor is only ever offered a photo upload where the upload endpoint will store the file, and
// the endpoint never tells an anonymous caller anything about a submission. Real route modules,
// handlers and rules, loaded through a tiny TS loader; only the outermost stores (Firestore,
// Storage) and the admin session are faked.
//   node --test contracts/checks/vendor-photos-optional/check-upload-lock-agreement.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SUBMISSION_ID = 'aB3dEfGh1234567890ZZ';
const OTHER_ID = 'zZ9876543210hGfEd3Ba';
const MISSING_ID = 'qQ1111111111222222WW';
const SECRET = 'test-secret-not-real';
const NOW = new Date('2026-12-04T10:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
// 8 PNG magic bytes + 'fakebody' (16 bytes), the same fixture the contract checks use.
const PNG_BASE64 = 'iVBORw0KGgpmYWtlYm9keQ==';
const PNG_BYTES = 16;
const noop = () => undefined;
const STATUSES = ['submitted', 'under-review', 'approved', 'rejected', 'paid', 'published', undefined];
const COUNTS = [0, 1, 2, 3];
const PATH_FIELDS = ['productPhoto1Path', 'productPhoto2Path', 'productPhoto3Path'];
const SLOTS = ['logo', 'product-photo-1', 'product-photo-2', 'product-photo-3'];

function transpile(file) {
  return ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function resolveRepoFile(spec, fromFile) {
  const base = spec.startsWith('@/') ? path.join(ROOT, spec.slice(2)) : path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // try the next candidate
    }
  }
  throw new Error(`Cannot resolve ${spec} from ${fromFile}`);
}

function makeLoader(stubs) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const require = (spec) => {
      if (Object.hasOwn(stubs, spec)) return stubs[spec];
      if (spec.startsWith('@/') || spec.startsWith('.')) return load(resolveRepoFile(spec, file));
      return globalThis.process.getBuiltinModule(spec.replace(/^node:/, ''));
    };
    vm.runInNewContext(
      transpile(file),
      {
        module: mod, exports: mod.exports, require, Buffer, Response, Request, Headers, URL, Promise,
        Object, Date, Math, Number, String, Array, Set, Map, JSON, Error, RegExp, Uint8Array,
        TextDecoder, TextEncoder, setTimeout, clearTimeout, ReadableStream, process,
        console: { error: noop, log: noop, warn: noop },
      },
      { filename: file },
    );
    return mod.exports;
  }
  return load;
}

function submissionDoc(status, count) {
  const doc = { status };
  PATH_FIELDS.slice(0, count).forEach((field, i) => {
    doc[field] = `vendors/${SUBMISSION_ID}/product-photo-${i + 1}.png`;
  });
  return doc;
}

// `hooks.afterStagedSave` runs right after a file is written to Storage: the race tests use it
// to land the committee's decision while the upload is in flight.
function fakeWorld(initialDoc, hooks = {}) {
  const state = { doc: initialDoc, saved: [], moved: [], deleted: [], updates: [], reads: 0 };
  const stubs = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'firebase-admin/firestore': {
      getFirestore: () => ({
        collection: () => ({
          doc: (id) => ({
            get: async () => {
              state.reads += 1;
              return { exists: id === SUBMISSION_ID, data: () => state.doc };
            },
            update: async (patch) => void state.updates.push({ id, patch }),
          }),
        }),
        runTransaction: async (fn) =>
          fn({
            get: async () => ({ exists: true, data: () => state.doc }),
            update: (ref, patch) => void state.updates.push({ id: SUBMISSION_ID, patch }),
          }),
      }),
    },
    'firebase-admin/storage': {
      getStorage: () => ({
        bucket: () => ({
          file: (p) => ({
            save: async () => {
              state.saved.push(p);
              hooks.afterStagedSave?.(state);
            },
            delete: async () => void state.deleted.push(p),
            move: async (dest) => void state.moved.push({ from: p, to: dest.path }),
            path: p,
          }),
        }),
      }),
    },
    '@/lib/firebase-admin': { initAdmin: noop, getStorageBucketName: () => 'bucket' },
    '@/lib/secrets': { getSecret: () => SECRET },
    '@/lib/admin-auth': {
      getAdminSession: async () => ({ ok: true, decodedToken: {} }),
      hasCapability: () => true,
    },
    '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => noop },
    '@/lib/tickets-constants': { NATIONAL_SHOW_ID: 'national-show' },
    '@/lib/site-hosts': { nosOrigin: () => 'https://example.test' },
    '@/lib/admin-request-guard': { refuseCrossSiteAdminRequest: () => null },
  };
  return { state, load: makeLoader(stubs) };
}

function mintToken(world, { id = SUBMISSION_ID, secret = SECRET, now = new Date(), ttlMs } = {}) {
  const { mintVendorPhotoResumeToken } = world.load(path.join(ROOT, 'lib/vendor-photo-resume-token.ts'));
  return mintVendorPhotoResumeToken({ vendorSubmissionId: id, secret, now, ttlMs }).token;
}

async function offeredByAdminButton(world, status, count) {
  const { decidePhotoLink } = world.load(path.join(ROOT, 'lib/vendor-photo-link-eligibility.ts'));
  return decidePhotoLink({ status, uploadedProductPhotoCount: count }).ok;
}

async function issuedByResendRoute(world) {
  const { POST } = world.load(path.join(ROOT, 'app/api/admin/vendors/[id]/resend-photo-link/route.ts'));
  const response = await POST(new Request('http://localhost/x', { method: 'POST' }), {
    params: Promise.resolve({ id: SUBMISSION_ID }),
  });
  const body = await response.json();
  return { issued: response.status === 200 && typeof body.photoUrl === 'string', status: response.status, body };
}

async function pageState(world, doc) {
  const { resolveVendorPhotoResumeState } = world.load(path.join(ROOT, 'lib/vendor-photo-resume-gate.ts'));
  const token = mintToken(world, { now: NOW });
  return resolveVendorPhotoResumeState({ token, secret: SECRET, now: NOW, loadSubmission: async () => doc });
}

async function upload(world, { slot = 'product-photo-1', id = SUBMISSION_ID, token } = {}) {
  const { POST } = world.load(path.join(ROOT, 'app/api/vendors/[id]/marketing-asset/route.ts'));
  const request = new Request(`http://localhost/api/vendors/${id}/marketing-asset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' },
    body: JSON.stringify({
      assetSlot: slot, fileName: 'photo.png', mimeType: 'image/png', sizeBytes: PNG_BYTES, fileBase64: PNG_BASE64,
      ...(token ? { resumeToken: token } : {}),
    }),
  });
  const response = await POST(request, { params: Promise.resolve({ id }) });
  const text = await response.text();
  const { state } = world;
  return {
    status: response.status,
    ok: response.ok,
    text,
    headers: JSON.stringify([...response.headers.entries()].sort()),
    claimsSuccess: response.ok && JSON.parse(text).accepted === true,
    stored: state.moved.length === 1 && state.updates.length === 1,
    wroteNothing: state.moved.length === 0 && state.updates.length === 0,
  };
}

// ---- status x count: the four places agree (a holder of the link is the vendor) ----
const rows = [];
for (const status of STATUSES) {
  for (const count of COUNTS) {
    const doc = submissionDoc(status, count);
    const button = await offeredByAdminButton(fakeWorld(doc), status, count);
    const resend = await issuedByResendRoute(fakeWorld(doc));
    const page = await pageState(fakeWorld(doc), doc);
    const slot = page.kind === 'upload' ? page.missingSlots[0] : `product-photo-${Math.min(count + 1, 3)}`;
    const holderWorld = fakeWorld(doc);
    const endpoint = await upload(holderWorld, { slot, token: mintToken(holderWorld) });
    rows.push({ status: String(status), count, button, resend: resend.issued, page: page.kind, endpoint,
      fields: page.kind === 'upload' });
  }
}

test('status x count table (printed for the report)', () => {
  const lines = rows.map((r) =>
    `${r.status.padEnd(13)} ${r.count}  button=${String(r.button).padEnd(5)} resend=${String(r.resend).padEnd(5)}` +
    ` page=${r.page.padEnd(8)} link-holder endpoint=${r.endpoint.status} stored=${r.endpoint.stored}`);
  process.stdout.write(`${lines.join('\n')}\n`);
});

test('where a link is offered the endpoint stores; where it is not, nothing offers one', () => {
  for (const r of rows.filter((x) => x.count < 3)) {
    const label = `${r.status}/${r.count}`;
    assert.equal(r.button, r.endpoint.stored, `${label}: admin button vs endpoint storing`);
    assert.equal(r.resend, r.endpoint.stored, `${label}: resend route vs endpoint storing`);
    assert.equal(r.fields, r.endpoint.stored, `${label}: upload fields vs endpoint storing`);
  }
  for (const r of rows.filter((x) => x.count === 3)) {
    assert.equal(r.button || r.resend || r.fields, false, `${r.status}/3: nothing offered for a full set`);
  }
});

test('a link holder is told the truth: 409 and nothing stored for a decided submission', () => {
  for (const r of rows.filter((x) => x.status === 'approved' || x.status === 'rejected')) {
    assert.equal(r.endpoint.status, 409, `${r.status}/${r.count}`);
    assert.equal(r.endpoint.ok, false, `${r.status}/${r.count}: widget treats !res.ok as failure`);
    assert.equal(r.endpoint.wroteNothing, true, `${r.status}/${r.count}: nothing stored or written`);
  }
  const widget = readFileSync(path.join(ROOT, 'components/vendors/VendorMarketingUploadField.tsx'), 'utf8');
  assert.match(widget, /if \(res\.ok\) \{[\s\S]*?setStatus\('success'\)[\s\S]*?\} else \{\s*setStatus\('error'\)/);
  assert.match(widget, /resumeToken/);
});

test('a link holder on an undecided submission stores and is told success', () => {
  for (const r of rows.filter((x) => ['submitted', 'under-review', 'paid', 'published', 'undefined'].includes(x.status))) {
    assert.equal(r.endpoint.status, 202, `${r.status}/${r.count}`);
    assert.equal(r.endpoint.stored, true, `${r.status}/${r.count}: stored`);
  }
});

// ---- anonymous callers learn nothing ----
test('anonymous: unknown, malformed, undecided, approved and rejected ids are indistinguishable', async () => {
  const cases = [
    { label: 'unknown id', id: MISSING_ID, doc: submissionDoc('submitted', 0) },
    { label: 'malformed id', id: 'short', doc: submissionDoc('submitted', 0) },
    { label: 'undecided', id: SUBMISSION_ID, doc: submissionDoc('submitted', 0) },
    { label: 'approved', id: SUBMISSION_ID, doc: submissionDoc('approved', 0) },
    { label: 'rejected', id: SUBMISSION_ID, doc: submissionDoc('rejected', 1) },
  ];
  for (const slot of SLOTS) {
    const results = [];
    for (const c of cases) results.push({ ...c, ...(await upload(fakeWorld(c.doc), { slot, id: c.id })) });
    for (const r of results) {
      assert.equal(r.status, 202, `${slot}/${r.label}`);
      assert.equal(r.text, results[0].text, `${slot}/${r.label}: body`);
      assert.equal(r.headers, results[0].headers, `${slot}/${r.label}: headers`);
    }
    for (const r of results.filter((x) => x.label === 'approved' || x.label === 'rejected')) {
      assert.equal(r.wroteNothing, true, `${slot}/${r.label}: nothing stored`);
    }
  }
});

test('anonymous: a decided submission costs the same single read as an unknown one', async () => {
  const decided = fakeWorld(submissionDoc('approved', 0));
  const unknown = fakeWorld(submissionDoc('approved', 0));
  await upload(decided);
  await upload(unknown, { id: MISSING_ID });
  assert.equal(decided.state.reads, unknown.state.reads);
});

test('a wrong, expired or other-submission token is treated as anonymous', async () => {
  const doc = submissionDoc('approved', 0);
  const world = fakeWorld(doc);
  const bad = {
    'wrong secret': mintToken(world, { secret: 'another-secret-not-real' }),
    expired: mintToken(world, { now: new Date(Date.now() - 10 * DAY_MS), ttlMs: DAY_MS }),
    'other submission': mintToken(world, { id: OTHER_ID }),
    garbage: 'not-a-token',
  };
  for (const [label, token] of Object.entries(bad)) {
    const r = await upload(fakeWorld(doc), { token });
    assert.equal(r.status, 202, label);
    assert.equal(r.text, '{"accepted":true}', label);
    assert.equal(r.wroteNothing, true, label);
  }
});

test('logo and photo slots behave alike for anonymous callers and link holders', async () => {
  for (const slot of SLOTS) {
    const anon = await upload(fakeWorld(submissionDoc('approved', 0)), { slot });
    assert.equal(anon.status, 202, `${slot} anonymous`);
    assert.equal(anon.wroteNothing, true, `${slot} anonymous`);
    const holder = fakeWorld(submissionDoc('approved', 0));
    const held = await upload(holder, { slot, token: mintToken(holder) });
    assert.equal(held.status, 409, `${slot} holder`);
    assert.equal(held.wroteNothing, true, `${slot} holder`);
  }
});

// ---- the race: a decision lands while the file is in flight ----
test('race: decided mid-upload leaves no stored object and never touches the real path', async () => {
  const decideNow = (state) => {
    state.doc = { ...state.doc, status: 'approved' };
  };
  const anonWorld = fakeWorld(submissionDoc('submitted', 1), { afterStagedSave: decideNow });
  const anon = await upload(anonWorld, { slot: 'product-photo-2' });
  assert.equal(anon.status, 202);
  assert.equal(anon.text, '{"accepted":true}');
  const holderWorld = fakeWorld(submissionDoc('submitted', 1), { afterStagedSave: decideNow });
  const held = await upload(holderWorld, { slot: 'product-photo-2', token: mintToken(holderWorld) });
  assert.equal(held.status, 409);
  assert.equal(held.claimsSuccess, false);
  for (const { state } of [anonWorld, holderWorld]) {
    assert.equal(state.saved.length, 1);
    assert.match(state.saved[0], /\.staging-/, 'the file is only ever written to a staging object');
    assert.deepEqual(state.deleted, state.saved, 'the staged object is discarded');
    assert.equal(state.moved.length, 0, 'nothing is promoted to the real path');
    assert.equal(state.updates.length, 0, 'no Firestore field is written');
  }
});

test('the page and the button read the shared predicate, not their own copy', () => {
  const page = readFileSync(path.join(ROOT, 'lib/vendor-photo-resume-gate.ts'), 'utf8');
  const table = readFileSync(path.join(ROOT, 'components/admin/VendorReviewTable.tsx'), 'utf8');
  assert.match(page, /acceptsMarketingUploads/);
  assert.match(table, /decidePhotoLink/);
  assert.doesNotMatch(table, /status !== 'rejected'/);
});
