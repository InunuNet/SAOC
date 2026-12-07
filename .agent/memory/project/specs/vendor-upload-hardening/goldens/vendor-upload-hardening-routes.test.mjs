// Golden test vectors (vendor-upload-hardening ADR-1 v2 + ADR-2) at the HTTP boundary: the REAL route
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
// 8 PNG magic bytes + 'fakebody' (16 bytes); OLD is what the slot's legacy object held before.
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
 * One vendor submission and one bucket, both in memory. `events` is the global order of every Storage
 * and Firestore effect. Hooks model a decision or a resend landing between steps:
 * `afterRead(state, n)` after the n-th plain read, `onSave(state, path)` while Storage writes an
 * object, `afterTxCommit(state, n)` right after the n-th transaction commits (may return a promise
 * that holds that request's post-commit work), `failMove` / `failDelete` make those Storage calls throw.
 */
function fakeWorld(doc, { objects = {}, hooks = {} } = {}) {
  const state = { doc: { ...doc }, objects: new Map(Object.entries(objects)), events: [], plainReads: 0, txCommits: 0, txWrites: [], plainWrites: [] };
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
      state.events.push(['plain-update']);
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
      if (pending.length > 0) {
        state.txCommits += 1;
        state.events.push(['commit', state.txCommits]);
        if (hooks.afterTxCommit) await hooks.afterTxCommit(state, state.txCommits);
      }
      return result;
    },
  };
  const file = (p) => ({
    name: p,
    save: async (bytes, opts) => {
      const createOnly = Boolean(opts && opts.preconditionOpts && opts.preconditionOpts.ifGenerationMatch === 0);
      state.events.push(['save', p, createOnly]);
      if (hooks.onSave) hooks.onSave(state, p);
      if (createOnly && state.objects.has(p)) throw new Error(`precondition failed: ${p} exists`);
      state.objects.set(p, Buffer.from(bytes).toString('base64'));
    },
    move: async (dest) => {
      const to = typeof dest === 'string' ? dest : dest.name;
      state.events.push(['move', p, to]);
      if (hooks.failMove) throw new Error('storage down');
      if (!state.objects.has(p)) throw new Error(`no such object ${p}`);
      state.objects.set(to, state.objects.get(p));
      state.objects.delete(p);
    },
    delete: async (opts) => {
      state.events.push(['delete', p]);
      if (hooks.failDelete) throw new Error('storage down');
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
  state.pointer = (field) => state.doc[field];
  state.pointedBytes = (field) => (typeof state.doc[field] === 'string' ? state.objects.get(state.doc[field]) : undefined);
  return { state, load: makeLoader(stubs) };
}

const ROUTES = {
  'marketing-asset': {
    file: 'app/api/vendors/[id]/marketing-asset/route.ts',
    body: { assetSlot: 'logo', fileName: 'logo.png', mimeType: 'image/png', sizeBytes: 16, fileBase64: PNG_BASE64 },
    plannedPath: `vendor-marketing/${ID}/logo.png`,
    revision: new RegExp(`^vendor-marketing/${ID}/logo\\.[0-9a-f]{32}\\.png$`),
    pathField: 'logoPath',
  },
  'proof-of-payment': {
    file: 'app/api/vendors/[id]/proof-of-payment/route.ts',
    body: { fileName: 'proof.png', mimeType: 'image/png', sizeBytes: 16, fileBase64: PNG_BASE64 },
    plannedPath: `vendor-proofs/${ID}/proof-of-payment.png`,
    revision: new RegExp(`^vendor-proofs/${ID}/proof-of-payment\\.[0-9a-f]{32}\\.png$`),
    pathField: 'proofOfPaymentPath',
  },
};

/** A submission whose slot already holds the legacy object (what every record uploaded before this change has). */
const holding = (route, status = 'submitted', extra = {}) => [
  { status, [route.pathField]: route.plannedPath, ...extra },
  { [route.plannedPath]: OLD_BYTES },
];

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

/** A route that throws is reported as `threw`, so a vector can say a refusal must still be a 409. */
async function upload(world, routeName, resumeToken, fileBase64 = PNG_BASE64) {
  const route = ROUTES[routeName];
  const { POST: handle } = world.load(route.file);
  try {
    const response = await handle(
      jsonRequest(`http://localhost/api/vendors/${ID}/${routeName}`, { ...route.body, fileBase64, resumeToken }),
      { params: Promise.resolve({ id: ID }) },
    );
    return { status: response.status, body: await response.json() };
  } catch (error) {
    return { status: 'threw', body: { error: String(error && error.message) } };
  }
}

async function resend(world) {
  const { POST: handle } = world.load('app/api/admin/vendors/[id]/resend-photo-link/route.ts');
  const response = await handle(
    jsonRequest(`http://localhost/api/admin/vendors/${ID}/resend-photo-link`, {}),
    { params: Promise.resolve({ id: ID }) },
  );
  return { status: response.status, body: await response.json() };
}

const noMutationAfter = (state, index, field) =>
  state.events.slice(index).every(([kind, p, to]) =>
    kind !== 'plain-update' && kind !== 'commit' && kind !== 'save' && (kind !== 'move' || to !== state.pointer(field)) &&
    (kind !== 'delete' || p !== state.pointer(field)));

for (const routeName of Object.keys(ROUTES)) {
  const route = ROUTES[routeName];
  const field = route.pathField;

  test(`${routeName} R1: an upload writes one new revision object create-only and the transaction points the slot at it`, async () => {
    const [doc, objects] = holding(route);
    const world = fakeWorld(doc, { objects });
    const result = await upload(world, routeName, mintToken(world));
    assert.deepEqual(result, { status: 202, body: { accepted: true } });
    const pointer = world.state.pointer(field);
    assert.match(pointer, route.revision, 'the slot points at a revision object');
    assert.equal(world.state.pointedBytes(field), PNG_BASE64, 'holding the uploaded bytes');
    const saves = world.state.events.filter((e) => e[0] === 'save');
    assert.equal(saves.length, 1);
    assert.equal(saves[0][2], true, 'the save is create-only (ifGenerationMatch 0): it can never replace an object');
    assert.equal(world.state.events.some((e) => e[0] === 'move'), false, 'no move: nothing is promoted after the commit');
    assert.equal(world.state.txWrites.length, 1, 'the pointer is written inside a transaction');
    assert.equal(world.state.plainWrites.length, 0, 'never by a plain update');
    assert.deepEqual([...world.state.objects.keys()], [pointer], 'the replaced legacy object is cleaned up');
  });

  test(`${routeName} R2: a decision landing after the gate is answered 409 to the link holder and changes nothing it names`, async () => {
    for (const decided of ['approved', 'rejected']) {
      const [doc, objects] = holding(route, 'under-review');
      const world = fakeWorld(doc, { objects, hooks: { afterRead: (s, n) => { if (n === 1) s.doc.status = decided; } } });
      const result = await upload(world, routeName, mintToken(world));
      assert.deepEqual(result, { status: 409, body: LOCKED_BODY }, decided);
      assert.equal(world.state.pointer(field), route.plannedPath, `${decided}: pointer untouched`);
      assert.equal(world.state.pointedBytes(field), OLD_BYTES, `${decided}: the decided asset is untouched`);
      assert.deepEqual([...world.state.objects.keys()], [route.plannedPath], `${decided}: the refused object is removed`);
      assert.equal(world.state.txWrites.length + world.state.plainWrites.length, 0, `${decided}: no field written`);
    }
  });

  test(`${routeName} R3: a decision landing while the bytes are being stored discards them`, async () => {
    const [doc, objects] = holding(route, 'under-review');
    const world = fakeWorld(doc, { objects, hooks: { onSave: (s) => { s.doc.status = 'approved'; } } });
    const result = await upload(world, routeName, mintToken(world));
    assert.deepEqual(result, { status: 409, body: LOCKED_BODY });
    assert.equal(world.state.pointedBytes(field), OLD_BYTES);
    assert.deepEqual([...world.state.objects.keys()], [route.plannedPath]);
    assert.equal(world.state.txWrites.length + world.state.plainWrites.length, 0);
  });

  test(`${routeName} R4: a superseded link is refused at the gate exactly like no link, before any Storage call`, async () => {
    const world = fakeWorld({ status: 'submitted', photoLinkGeneration: 1 });
    const superseded = await upload(world, routeName, mintToken(world, 0));
    const none = await upload(fakeWorld({ status: 'submitted' }), routeName, undefined);
    assert.deepEqual(superseded, { status: 403, body: REFUSED_BODY });
    assert.deepEqual(superseded, none, 'byte-identical to a request with no link');
    assert.deepEqual(world.state.events, [], 'no Storage or Firestore write');
  });

  test(`${routeName} R5: the current link after a resend uploads normally`, async () => {
    const world = fakeWorld({ status: 'submitted', photoLinkGeneration: 2 });
    const result = await upload(world, routeName, mintToken(world, 2));
    assert.deepEqual(result, { status: 202, body: { accepted: true } });
    assert.match(world.state.pointer(field), route.revision);
  });

  test(`${routeName} R6: a resend landing mid-upload discards the upload made with the old link`, async () => {
    const [doc, objects] = holding(route);
    const world = fakeWorld(doc, { objects, hooks: { onSave: (s) => { s.doc.photoLinkGeneration = 1; } } });
    const result = await upload(world, routeName, mintToken(world, 0));
    assert.equal(result.status, 409);
    assert.equal(world.state.pointer(field), route.plannedPath);
    assert.deepEqual([...world.state.objects.keys()], [route.plannedPath]);
  });

  test(`${routeName} R11 (Codex 1): an approval or a resend committing right after the upload sees exactly what stays`, async () => {
    for (const late of ['approve', 'resend']) {
      const [doc, objects] = holding(route, 'under-review');
      let seen = null;
      const world = fakeWorld(doc, {
        objects,
        hooks: {
          afterTxCommit: (s) => {
            if (late === 'approve') s.doc.status = 'approved';
            else s.doc.photoLinkGeneration = 1;
            seen = { pointer: s.pointer(field), bytes: s.pointedBytes(field), at: s.events.length };
          },
        },
      });
      await upload(world, routeName, mintToken(world));
      assert.ok(seen, `${late}: the upload committed`);
      assert.equal(world.state.pointer(field), seen.pointer, `${late}: pointer unchanged after the ${late}`);
      assert.equal(world.state.pointedBytes(field), seen.bytes, `${late}: the bytes the ${late} saw are the bytes that stay`);
      assert.ok(noMutationAfter(world.state, seen.at, field), `${late}: nothing the pointer names is written after the ${late}: ${JSON.stringify(world.state.events.slice(seen.at))}`);
    }
  });

  test(`${routeName} R12 (Codex 2): two uploads to one slot end on the LAST commit's object, bytes and timestamp`, async () => {
    const OTHER_PNG = 'iVBORw0KGgpvdGhlcmJvZA==';
    const [doc, objects] = holding(route);
    let releaseFirst;
    const firstHeld = new Promise((resolve) => { releaseFirst = resolve; });
    const world = fakeWorld(doc, { objects, hooks: { afterTxCommit: (s, n) => (n === 1 ? firstHeld : undefined) } });
    const first = upload(world, routeName, mintToken(world), PNG_BASE64);
    while (world.state.txCommits < 1) await new Promise((resolve) => setImmediate(resolve));
    const firstStamp = world.state.txWrites[0];
    const second = await upload(world, routeName, mintToken(world), OTHER_PNG);
    releaseFirst();
    const firstResult = await first;
    assert.equal(firstResult.status, 202);
    assert.equal(second.status, 202);
    const lastWrite = world.state.txWrites[world.state.txWrites.length - 1];
    assert.notEqual(lastWrite, firstStamp, 'the second upload committed last');
    assert.equal(world.state.pointedBytes(field), OTHER_PNG, 'the slot holds the last committed upload, not the first');
    assert.equal(world.state.pointer(field), lastWrite[field], 'the pointer is the last commit');
    const stampField = Object.keys(lastWrite).find((k) => k !== field);
    assert.equal(world.state.doc[stampField], lastWrite[stampField], 'and so is the timestamp');
    assert.deepEqual([...world.state.objects.keys()], [world.state.pointer(field)], 'every superseded object is cleaned up');
  });

  test(`${routeName} R13 (Codex 3): Storage failing after the commit never leaves the slot pointing at a missing object`, async () => {
    for (const legacy of [true, false]) {
      const [doc, objects] = legacy ? holding(route) : [{ status: 'submitted' }, {}];
      const world = fakeWorld(doc, { objects, hooks: { failMove: true, failDelete: true } });
      const result = await upload(world, routeName, mintToken(world));
      const label = legacy ? 'replacing' : 'first upload';
      assert.deepEqual(result, { status: 202, body: { accepted: true } }, label);
      assert.equal(world.state.pointedBytes(field), PNG_BASE64, `${label}: the pointer names an object holding the upload`);
    }
  });

  test(`${routeName} R14 (Codex 4): a refused upload whose cleanup fails still answers 409 and leaves the slot as it was`, async () => {
    const [doc, objects] = holding(route, 'under-review');
    const world = fakeWorld(doc, { objects, hooks: { onSave: (s) => { s.doc.status = 'approved'; }, failDelete: true } });
    const result = await upload(world, routeName, mintToken(world));
    assert.deepEqual(result, { status: 409, body: LOCKED_BODY });
    assert.equal(world.state.pointer(field), route.plannedPath);
    assert.equal(world.state.pointedBytes(field), OLD_BYTES);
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
