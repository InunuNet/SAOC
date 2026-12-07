// Golden test vectors (vendor-upload-hardening ADR-1 + ADR-2) at the HTTP boundary: the REAL route
// modules (marketing-asset, proof-of-payment, admin resend-photo-link) run in process against an
// in-memory fake Firestore (with transactions) and fake Storage. firebase-admin, Next and the admin
// session are stubbed modules, so nothing reaches a network or a live project; every token is minted
// in-test with a fixed test secret. No live data is read or written.
//   node --test scripts/checks/regressions/vendor-upload-hardening-routes.test.mjs
// VUH_ROOT=<checkout> points the test at another checkout (default: the nearest package.json above).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

function findRoot() {
  if (process.env.VUH_ROOT) return path.resolve(process.env.VUH_ROOT);
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (!existsSync(path.join(dir, 'package.json'))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error('no package.json above the test file');
    dir = up;
  }
  return dir;
}
const ROOT = findRoot();
const noop = () => undefined;
const ID = 'aB3dEfGh1234567890ZZ';
// The fixture record carries no environment stamp (a legacy beta record), so requests come from the beta host.
const HOST = 'beta.saoc.co.za';
// 8 PNG magic bytes + 'fakebody' (16 bytes); OLD is what the real object held before.
const PNG_BASE64 = 'iVBORw0KGgpmYWtlYm9keQ==';
const OLD_BYTES = 'b2xkLWJ5dGVz';
const TEST_SECRET = 'golden-test-photo-resume-secret';
const SECRET_NAME = 'VENDOR_STAND_PAYMENT_TOKEN_SECRET';
const REFUSED_BODY = { error: 'This photo upload link is no longer valid. Please contact SAOC if you believe this is an error.' };
const LOCKED_BODY = { error: 'This submission is no longer accepting uploads.' };
process.env[SECRET_NAME] = TEST_SECRET;

function transpile(file) {
  return ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function resolveRepoFile(spec, fromFile) {
  const base = spec.startsWith('@/') ? path.join(ROOT, spec.slice(2)) : path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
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
        Object, Date, Math, Number, String, Array, Set, Map, JSON, Error, RangeError, TypeError, RegExp,
        Uint8Array, TextDecoder, TextEncoder, setTimeout, clearTimeout, ReadableStream, process,
        console: { error: noop, log: noop, warn: noop },
      },
      { filename: file },
    );
    return mod.exports;
  }
  return (rel) => load(path.join(ROOT, rel));
}

/**
 * One vendor submission and one bucket, both in memory. `hooks.afterRead(state, n)` runs after the
 * n-th plain document read, `hooks.onSave(state, path)` when Storage saves an object; both model a
 * decision or a resend landing while an upload is in flight. Transactions read and write `doc`.
 */
function fakeWorld(doc, { objects = {}, hooks = {} } = {}) {
  const state = { doc: { ...doc }, objects: new Map(Object.entries(objects)), log: [], plainReads: 0, txWrites: [], plainWrites: [] };
  // A snapshot is the document as it was when read, like Firestore's.
  const snap = () => {
    const copy = state.doc === null ? undefined : { ...state.doc };
    return { exists: copy !== undefined, data: () => (copy === undefined ? undefined : { ...copy }) };
  };
  const ref = (id) => ({
    id,
    get: async () => {
      state.plainReads += 1;
      const result = id === ID ? snap() : { exists: false, data: () => undefined };
      if (hooks.afterRead) hooks.afterRead(state, state.plainReads);
      return result;
    },
    update: async (fields) => {
      state.plainWrites.push(fields);
      Object.assign(state.doc, fields);
    },
  });
  const db = {
    collection: () => ({ doc: ref }),
    runTransaction: async (fn) => {
      const pending = [];
      const tx = {
        get: async (r) => (r.id === ID ? snap() : { exists: false, data: () => undefined }),
        update: (r, fields) => { pending.push([r.id, fields]); return tx; },
        set: () => { throw new Error('unexpected tx.set'); },
      };
      const result = await fn(tx);
      for (const [, fields] of pending) {
        state.txWrites.push(fields);
        Object.assign(state.doc, fields);
      }
      return result;
    },
  };
  const file = (p) => ({
    name: p,
    save: async (bytes) => {
      state.log.push(['save', p]);
      if (hooks.onSave) hooks.onSave(state, p);
      state.objects.set(p, Buffer.from(bytes).toString('base64'));
    },
    move: async (dest) => {
      const to = typeof dest === 'string' ? dest : dest.name;
      state.log.push(['move', p, to]);
      if (!state.objects.has(p)) throw new Error(`no such object ${p}`);
      state.objects.set(to, state.objects.get(p));
      state.objects.delete(p);
    },
    delete: async (opts) => {
      state.log.push(['delete', p]);
      if (!state.objects.has(p) && !(opts && opts.ignoreNotFound)) throw new Error(`no such object ${p}`);
      state.objects.delete(p);
    },
  });
  const stubs = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    'next/headers': { headers: async () => new Headers({ host: HOST }) },
    'firebase-admin/firestore': { getFirestore: () => db, FieldValue: {} },
    'firebase-admin/storage': { getStorage: () => ({ bucket: () => ({ file }) }) },
    '@/lib/firebase-admin': { initAdmin: noop, getStorageBucketName: () => 'fake-bucket' },
    '@/lib/admin-auth': { getAdminSession: async () => ({ ok: true, decodedToken: { email: 'admin@example.test' } }), hasCapability: () => true },
    '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => async () => null },
    '@/lib/admin-request-guard': { refuseCrossSiteAdminRequest: () => null },
  };
  state.stagingLeft = () => [...state.objects.keys()].filter((k) => k.includes('.staging-'));
  state.savedPaths = () => state.log.filter((e) => e[0] === 'save').map((e) => e[1]);
  return { state, load: makeLoader(stubs) };
}

const ROUTES = {
  'marketing-asset': {
    file: 'app/api/vendors/[id]/marketing-asset/route.ts',
    body: { assetSlot: 'logo', fileName: 'logo.png', mimeType: 'image/png', sizeBytes: 16, fileBase64: PNG_BASE64 },
    finalPath: `vendor-marketing/${ID}/logo.png`,
    pathField: 'logoPath',
  },
  'proof-of-payment': {
    file: 'app/api/vendors/[id]/proof-of-payment/route.ts',
    body: { fileName: 'proof.png', mimeType: 'image/png', sizeBytes: 16, fileBase64: PNG_BASE64 },
    finalPath: `vendor-proofs/${ID}/proof-of-payment.png`,
    pathField: 'proofOfPaymentPath',
  },
};

function mintToken(world, generation) {
  const { mintVendorPhotoResumeToken } = world.load('lib/vendor-photo-resume-token.ts');
  return mintVendorPhotoResumeToken({
    vendorSubmissionId: ID, secret: TEST_SECRET, now: new Date(), ...(generation ? { generation } : {}),
  }).token;
}

// An in-process Request handed straight to the imported route handler; nothing is fetched. This file
// is registered FAKE in contracts/checks/live-write-guard/writers-registry.json (spec section 6).
function jsonRequest(url, payload) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7', host: HOST, origin: `https://${HOST}` },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

async function upload(world, routeName, resumeToken) {
  const route = ROUTES[routeName];
  const { POST: handle } = world.load(route.file);
  const response = await handle(
    jsonRequest(`http://localhost/api/vendors/${ID}/${routeName}`, { ...route.body, resumeToken }),
    { params: Promise.resolve({ id: ID }) },
  );
  return { status: response.status, body: await response.json() };
}

async function resend(world) {
  const { POST: handle } = world.load('app/api/admin/vendors/[id]/resend-photo-link/route.ts');
  const response = await handle(
    jsonRequest(`http://localhost/api/admin/vendors/${ID}/resend-photo-link`, {}),
    { params: Promise.resolve({ id: ID }) },
  );
  return { status: response.status, body: await response.json() };
}

for (const routeName of Object.keys(ROUTES)) {
  const route = ROUTES[routeName];

  test(`${routeName} R1: an undecided upload is staged, committed in a transaction, promoted; nothing left behind`, async () => {
    const world = fakeWorld({ status: 'submitted' }, { objects: { [route.finalPath]: OLD_BYTES } });
    const result = await upload(world, routeName, mintToken(world));
    assert.deepEqual(result, { status: 202, body: { accepted: true } });
    assert.equal(world.state.objects.get(route.finalPath), PNG_BASE64, 'the real object holds the new bytes');
    assert.ok(world.state.savedPaths().every((p) => p.startsWith(`${route.finalPath}.staging-`)), 'bytes are only saved to a staging object');
    assert.deepEqual(world.state.stagingLeft(), []);
    assert.equal(world.state.txWrites.length, 1, 'the path fields are written inside a transaction');
    assert.equal(world.state.plainWrites.length, 0, 'never by a plain update');
    assert.equal(world.state.doc[route.pathField], route.finalPath);
  });

  test(`${routeName} R2: a decision landing after the gate is answered 409 to the link holder and stores nothing`, async () => {
    for (const decided of ['approved', 'rejected']) {
      const world = fakeWorld({ status: 'under-review' }, {
        objects: { [route.finalPath]: OLD_BYTES },
        hooks: { afterRead: (s, n) => { if (n === 1) s.doc.status = decided; } },
      });
      const result = await upload(world, routeName, mintToken(world));
      assert.deepEqual(result, { status: 409, body: LOCKED_BODY }, decided);
      assert.equal(world.state.objects.get(route.finalPath), OLD_BYTES, `${decided}: the decided asset is untouched`);
      assert.deepEqual(world.state.stagingLeft(), [], `${decided}: no orphaned staging object`);
      assert.equal(world.state.txWrites.length + world.state.plainWrites.length, 0, `${decided}: no field written`);
    }
  });

  test(`${routeName} R3: a decision landing while the bytes are being stored discards them`, async () => {
    const world = fakeWorld({ status: 'under-review' }, {
      objects: { [route.finalPath]: OLD_BYTES },
      hooks: { onSave: (s) => { s.doc.status = 'approved'; } },
    });
    const result = await upload(world, routeName, mintToken(world));
    assert.deepEqual(result, { status: 409, body: LOCKED_BODY });
    assert.equal(world.state.objects.get(route.finalPath), OLD_BYTES);
    assert.deepEqual(world.state.stagingLeft(), []);
    assert.equal(world.state.txWrites.length + world.state.plainWrites.length, 0);
  });

  test(`${routeName} R4: a superseded link is refused at the gate exactly like no link, before any Storage call`, async () => {
    const world = fakeWorld({ status: 'submitted', photoLinkGeneration: 1 });
    const superseded = await upload(world, routeName, mintToken(world, 0));
    const none = await upload(fakeWorld({ status: 'submitted' }), routeName, undefined);
    assert.deepEqual(superseded, { status: 403, body: REFUSED_BODY });
    assert.deepEqual(superseded, none, 'byte-identical to a request with no link');
    assert.deepEqual(world.state.log, [], 'no Storage call');
    assert.equal(world.state.txWrites.length + world.state.plainWrites.length, 0);
  });

  test(`${routeName} R5: the current link after a resend uploads normally`, async () => {
    const world = fakeWorld({ status: 'submitted', photoLinkGeneration: 2 });
    const result = await upload(world, routeName, mintToken(world, 2));
    assert.deepEqual(result, { status: 202, body: { accepted: true } });
    assert.equal(world.state.doc[route.pathField], route.finalPath);
  });

  test(`${routeName} R6: a resend landing mid-upload discards the upload made with the old link`, async () => {
    const world = fakeWorld({ status: 'submitted' }, {
      objects: { [route.finalPath]: OLD_BYTES },
      hooks: { onSave: (s) => { s.doc.photoLinkGeneration = 1; } },
    });
    const result = await upload(world, routeName, mintToken(world, 0));
    assert.equal(result.status, 409);
    assert.equal(world.state.objects.get(route.finalPath), OLD_BYTES);
    assert.deepEqual(world.state.stagingLeft(), []);
    assert.equal(world.state.doc[route.pathField], undefined);
  });
}

test('resend R7: rotates the generation in a transaction and returns a link for the new generation; the old link dies', async () => {
  const world = fakeWorld({ status: 'submitted' });
  const oldLink = mintToken(world, 0);
  const result = await resend(world);
  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);
  // The written object comes from the route's realm (vm); compare it as plain JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(world.state.txWrites)), [{ photoLinkGeneration: 1 }], 'exactly one transactional write: the generation');
  assert.equal(world.state.plainWrites.length, 0);
  const newLink = new URL(result.body.photoUrl).searchParams.get('token');
  const { verifyVendorPhotoResumeToken } = world.load('lib/vendor-photo-resume-token.ts');
  const verified = verifyVendorPhotoResumeToken({ token: newLink, secret: TEST_SECRET, now: new Date() });
  assert.equal(verified.ok, true);
  assert.equal(verified.generation, 1);
  assert.equal(verified.vendorSubmissionId, ID);
  assert.deepEqual(await upload(world, 'marketing-asset', oldLink), { status: 403, body: REFUSED_BODY }, 'the old link is dead');
  assert.equal((await upload(world, 'marketing-asset', newLink)).status, 202, 'the new link works');
});

test('resend R8: a second resend kills the first resend link', async () => {
  const world = fakeWorld({ status: 'under-review', photoLinkGeneration: 1 });
  const first = mintToken(world, 1);
  const result = await resend(world);
  assert.equal(result.status, 200);
  assert.equal(world.state.doc.photoLinkGeneration, 2);
  assert.deepEqual(await upload(world, 'proof-of-payment', first), { status: 403, body: REFUSED_BODY });
});

test('resend R9: decided, full or unconfigured submissions are refused and their generation is not touched', async () => {
  const own = (n) => `vendor-marketing/${ID}/product-photo-${n}.png`;
  const cases = [
    [{ status: 'approved' }, 409],
    [{ status: 'rejected' }, 409],
    [{ status: 'submitted', productPhoto1Path: own(1), productPhoto2Path: own(2), productPhoto3Path: own(3) }, 409],
  ];
  for (const [doc, status] of cases) {
    const world = fakeWorld(doc);
    const result = await resend(world);
    assert.equal(result.status, status, JSON.stringify(doc));
    assert.equal(world.state.txWrites.length + world.state.plainWrites.length, 0, `${JSON.stringify(doc)}: nothing written`);
    assert.equal(world.state.doc.photoLinkGeneration, undefined);
  }
  const saved = process.env[SECRET_NAME];
  delete process.env[SECRET_NAME];
  try {
    const world = fakeWorld({ status: 'submitted' });
    const result = await resend(world);
    assert.equal(result.status, 503, 'no secret: no link can be minted');
    assert.equal(world.state.txWrites.length + world.state.plainWrites.length, 0, 'so no existing link is revoked either');
  } finally {
    process.env[SECRET_NAME] = saved;
  }
});

test('resend R10: a foreign product photo path does not count toward full (P3), so a link is still issued', async () => {
  const own = (n) => `vendor-marketing/${ID}/product-photo-${n}.png`;
  const world = fakeWorld({ status: 'submitted', productPhoto1Path: 'vendor-marketing/someoneElse/product-photo-1.png', productPhoto2Path: own(2), productPhoto3Path: own(3) });
  const result = await resend(world);
  assert.equal(result.status, 200);
  assert.equal(world.state.doc.photoLinkGeneration, 1);
});
