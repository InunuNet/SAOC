// Regression test (round2 BUG 11): the public vendor upload routes (marketing-asset and
// proof-of-payment) must not replace a file once the submission is approved or rejected, and must
// answer exactly as before (same 202 body) so whether an id exists is still not revealed.
// Real route modules and handlers, loaded through a tiny TS loader; fake Firestore and Storage.
//   node --test scripts/checks/regressions/vendor-upload-status-lock.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SUBMISSION_ID = 'aB3dEfGh1234567890ZZ';
const MISSING_ID = 'zZ9876543210hGfEd3Ba';
// 8 PNG magic bytes + 'fakebody' (16 bytes), the same fixture the contract checks use.
const PNG_BASE64 = 'iVBORw0KGgpmYWtlYm9keQ==';
const PNG_BYTES = 16;
const noop = () => undefined;
const VENDOR_UPLOAD_LOCKED_ERROR = 'This submission is no longer accepting uploads.';
const VENDOR_UPLOAD_REFUSED_ERROR =
  'This photo upload link is no longer valid. Please contact SAOC if you believe this is an error.';
// The upload gate (vendor-upload-token-gate) needs the photo-resume secret; a fixed test value.
const TEST_SECRET = 'regression-test-photo-resume-secret';
process.env.VENDOR_STAND_PAYMENT_TOKEN_SECRET = TEST_SECRET;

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

// `status` may be a list: each read of the submission returns the next entry (the last repeats),
// which models an admin deciding while an upload is in flight. Storage keeps a set of object paths
// (save adds, move renames, delete removes) so the staged promote is observable; Firestore has
// transactions (tx.get / tx.update), which is the only way the routes write the submission now.
function fakeWorld(status) {
  const statuses = Array.isArray(status) ? [...status] : [status];
  const state = {
    docs: { [SUBMISSION_ID]: { status: statuses[0] } },
    objects: new Set(),
    updates: [],
  };
  const readDoc = async (id) => {
    if (state.docs[id] !== undefined) {
      state.docs[id] = { status: statuses.length > 1 ? statuses.shift() : statuses[0] };
    }
    return { exists: state.docs[id] !== undefined, data: () => state.docs[id] };
  };
  const stubs = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'firebase-admin/firestore': {
      getFirestore: () => ({
        collection: () => ({
          doc: (id) => ({ id, get: () => readDoc(id) }),
        }),
        runTransaction: async (fn) =>
          fn({
            get: (ref) => readDoc(ref.id),
            update: (ref, patch) => void state.updates.push({ id: ref.id, patch }),
          }),
      }),
    },
    'firebase-admin/storage': {
      getStorage: () => ({
        bucket: () => ({
          file: (p) => ({
            save: async () => void state.objects.add(p),
            move: async (to) => {
              state.objects.delete(p);
              state.objects.add(to);
            },
            delete: async () => void state.objects.delete(p),
          }),
        }),
      }),
    },
    '@/lib/firebase-admin': { initAdmin: noop, getStorageBucketName: () => 'bucket' },
  };
  return { state, load: makeLoader(stubs) };
}

const ROUTES = {
  'marketing-asset': {
    file: 'app/api/vendors/[id]/marketing-asset/route.ts',
    body: { assetSlot: 'logo', fileName: 'logo.png', mimeType: 'image/png', sizeBytes: PNG_BYTES, fileBase64: PNG_BASE64 },
  },
  'proof-of-payment': {
    file: 'app/api/vendors/[id]/proof-of-payment/route.ts',
    body: { fileName: 'proof.png', mimeType: 'image/png', sizeBytes: PNG_BYTES, fileBase64: PNG_BASE64 },
  },
};

// The fixture document carries no environment stamp, so it is a legacy beta record (by-id rule,
// BI2/BI3): the request must come from the beta host for the route to see it. `host` null sends none.
// `token` is 'valid' (minted for the path id, the default), 'none', 'wrong' (another vendor's) or a string.
async function upload(routeName, status, id = SUBMISSION_ID, host = 'beta.saoc.co.za', token = 'valid') {
  const world = fakeWorld(status);
  const route = ROUTES[routeName];
  const { mintVendorPhotoResumeToken } = world.load(path.join(ROOT, 'lib/vendor-photo-resume-token.ts'));
  const mint = (vendorSubmissionId) =>
    mintVendorPhotoResumeToken({ vendorSubmissionId, secret: TEST_SECRET, now: new Date() }).token;
  const resumeToken = token === 'valid' ? mint(id) : token === 'wrong' ? mint('someOtherVendor12345') : token;
  const body = resumeToken === 'none' ? route.body : { ...route.body, resumeToken };
  const { POST } = world.load(path.join(ROOT, route.file));
  const request = new Request(`http://localhost/api/vendors/${id}/${routeName}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.7',
      ...(host === null ? {} : { host }),
    },
    body: JSON.stringify(body),
  });
  const response = await POST(request, { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json(), state: world.state };
}

for (const routeName of Object.keys(ROUTES)) {
  test(`${routeName}: an approved or rejected submission is not overwritten (the vendor holding its link is told 409)`, async () => {
    for (const status of ['approved', 'rejected']) {
      const result = await upload(routeName, status);
      assert.equal(result.status, 409, status);
      assert.deepEqual(result.body, { error: VENDOR_UPLOAD_LOCKED_ERROR }, status);
      assert.deepEqual([...result.state.objects], [], `${status}: nothing may be stored`);
      assert.equal(result.state.updates.length, 0, `${status}: nothing may be written`);
    }
  });

  test(`${routeName}: regression, a submitted or under-review submission still accepts the upload`, async () => {
    for (const status of ['submitted', 'under-review']) {
      const result = await upload(routeName, status);
      assert.equal(result.status, 202, status);
      assert.deepEqual(result.body, { accepted: true }, status);
      const real = [...result.state.objects];
      assert.equal(real.length, 1, `${status}: exactly the real object remains`);
      assert.ok(!real[0].includes('.staging-'), `${status}: no staging object left`);
      assert.equal(result.state.updates.length, 1, `${status}: one transactional update`);
    }
  });

  test(`${routeName}: an unstamped (legacy beta) record is missing to a live host and to a request with no host (BI2/BI3/BI4)`, async () => {
    for (const host of ['saoc.co.za', null]) {
      const result = await upload(routeName, 'submitted', SUBMISSION_ID, host);
      assert.equal(result.status, 403, String(host));
      assert.deepEqual(result.body, { error: VENDOR_UPLOAD_REFUSED_ERROR }, String(host));
      assert.equal(result.state.objects.size, 0, `${host}: nothing may be stored`);
      assert.equal(result.state.updates.length, 0, `${host}: nothing may be written`);
    }
  });

  test(`${routeName}: regression, an unknown id gets the identical response and no side effects`, async () => {
    const result = await upload(routeName, 'submitted', MISSING_ID);
    const noToken = await upload(routeName, 'submitted', SUBMISSION_ID, 'beta.saoc.co.za', 'none');
    assert.equal(result.status, 403);
    assert.deepEqual(result.body, { error: VENDOR_UPLOAD_REFUSED_ERROR });
    assert.deepEqual(result.body, noToken.body, 'same body as any token failure');
    assert.equal(result.state.objects.size, 0);
    assert.equal(result.state.updates.length, 0);
  });
}

for (const routeName of Object.keys(ROUTES)) {
  test(`${routeName}: a missing or wrong upload token gets the gate refusal and touches nothing`, async () => {
    for (const token of ['none', 'wrong', 'not-a-token']) {
      const result = await upload(routeName, 'submitted', SUBMISSION_ID, 'beta.saoc.co.za', token);
      assert.equal(result.status, 403, token);
      assert.deepEqual(result.body, { error: VENDOR_UPLOAD_REFUSED_ERROR }, token);
      assert.equal(result.state.objects.size, 0, `${token}: nothing may be stored`);
      assert.equal(result.state.updates.length, 0, `${token}: nothing may be written`);
    }
    const unknown = await upload(routeName, 'submitted', MISSING_ID, 'beta.saoc.co.za', 'none');
    assert.equal(unknown.status, 403, 'an unknown id is refused identically');
  });
}

for (const routeName of Object.keys(ROUTES)) {
  test(`${routeName}: a decision made while the upload is in flight gets 409 and stores nothing`, async () => {
    // vendor-upload-hardening spec section 5: the old 202 told the link holder "accepted" for an
    // upload that was dropped; the transaction now refuses it and the staging object is discarded.
    const result = await upload(routeName, ['submitted', 'approved']);
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { error: VENDOR_UPLOAD_LOCKED_ERROR });
    assert.equal(result.state.objects.size, 0, 'nothing at the real path, no staging object left');
    assert.equal(result.state.updates.length, 0, 'nothing may be written');
  });
}
