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
// which models an admin deciding while an upload is in flight.
function fakeWorld(status) {
  const statuses = Array.isArray(status) ? [...status] : [status];
  const state = {
    docs: { [SUBMISSION_ID]: { status: statuses[0] } },
    saved: [],
    updates: [],
  };
  const stubs = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'firebase-admin/firestore': {
      getFirestore: () => ({
        collection: () => ({
          doc: (id) => ({
            get: async () => {
              if (state.docs[id] !== undefined) {
                state.docs[id] = { status: statuses.length > 1 ? statuses.shift() : statuses[0] };
              }
              return { exists: state.docs[id] !== undefined, data: () => state.docs[id] };
            },
            update: async (patch) => void state.updates.push({ id, patch }),
          }),
        }),
      }),
    },
    'firebase-admin/storage': {
      getStorage: () => ({
        bucket: () => ({ file: (p) => ({ save: async () => void state.saved.push(p) }) }),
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
async function upload(routeName, status, id = SUBMISSION_ID, host = 'beta.saoc.co.za') {
  const world = fakeWorld(status);
  const route = ROUTES[routeName];
  const { POST } = world.load(path.join(ROOT, route.file));
  const request = new Request(`http://localhost/api/vendors/${id}/${routeName}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.7',
      ...(host === null ? {} : { host }),
    },
    body: JSON.stringify(route.body),
  });
  const response = await POST(request, { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json(), state: world.state };
}

for (const routeName of Object.keys(ROUTES)) {
  test(`${routeName}: an approved or rejected submission is not overwritten, response unchanged`, async () => {
    for (const status of ['approved', 'rejected']) {
      const result = await upload(routeName, status);
      assert.equal(result.status, 202, status);
      assert.deepEqual(result.body, { accepted: true }, status);
      assert.equal(result.state.saved.length, 0, `${status}: nothing may be stored`);
      assert.equal(result.state.updates.length, 0, `${status}: nothing may be written`);
    }
  });

  test(`${routeName}: regression, a submitted or under-review submission still accepts the upload`, async () => {
    for (const status of ['submitted', 'under-review']) {
      const result = await upload(routeName, status);
      assert.equal(result.status, 202, status);
      assert.deepEqual(result.body, { accepted: true }, status);
      assert.equal(result.state.saved.length, 1, `${status}: file stored`);
      assert.equal(result.state.updates.length, 1, `${status}: submission updated`);
    }
  });

  test(`${routeName}: an unstamped (legacy beta) record is missing to a live host and to a request with no host (BI2/BI3/BI4)`, async () => {
    for (const host of ['saoc.co.za', null]) {
      const result = await upload(routeName, 'submitted', SUBMISSION_ID, host);
      assert.equal(result.status, 202, String(host));
      assert.deepEqual(result.body, { accepted: true }, String(host));
      assert.equal(result.state.saved.length, 0, `${host}: nothing may be stored`);
      assert.equal(result.state.updates.length, 0, `${host}: nothing may be written`);
    }
  });

  test(`${routeName}: regression, an unknown id gets the identical response and no side effects`, async () => {
    const result = await upload(routeName, 'submitted', MISSING_ID);
    assert.equal(result.status, 202);
    assert.deepEqual(result.body, { accepted: true });
    assert.equal(result.state.saved.length, 0);
    assert.equal(result.state.updates.length, 0);
  });
}

for (const routeName of Object.keys(ROUTES)) {
  test(`${routeName}: a decision made while the upload is in flight stops the save`, async () => {
    const result = await upload(routeName, ['submitted', 'approved']);
    assert.equal(result.status, 202);
    assert.deepEqual(result.body, { accepted: true });
    assert.equal(result.state.saved.length, 0, 'nothing may be stored');
    assert.equal(result.state.updates.length, 0, 'nothing may be written');
  });
}
