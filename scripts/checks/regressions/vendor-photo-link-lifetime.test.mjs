// Golden test vectors (vendor-upload-hardening ADR-2): a leaked photo link dies when the admin
// resends the link (generation rotation), a decided submission refuses every link, and a vendor
// holding the latest link keeps uploading for its full 30 days. Pure modules only, loaded through a
// tiny TS loader; tokens are minted in-test with a fixed test secret. No network, no Firebase, no
// live data.
//   node --test scripts/checks/regressions/vendor-photo-link-lifetime.test.mjs
// VUH_ROOT=<checkout> points the test at another checkout (default: the nearest package.json above).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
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

function makeLoader(stubs = {}) {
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
        module: mod, exports: mod.exports, require, Buffer, Promise, Object, Date, Math, Number, String,
        Array, Set, Map, JSON, Error, RangeError, TypeError, RegExp, Uint8Array, TextDecoder, TextEncoder,
        process, console: { error: noop, log: noop, warn: noop },
      },
      { filename: file },
    );
    return mod.exports;
  }
  return (rel) => load(path.join(ROOT, rel));
}

const load = makeLoader();
const token = load('lib/vendor-photo-resume-token.ts');
const generation = load('lib/vendor-photo-link-generation.ts');
const gate = load('lib/vendor-upload-gate.ts');
const { resolveVendorPhotoResumeState } = load('lib/vendor-photo-resume-gate.ts');
const { decidePhotoLinkRotation } = load('lib/vendor-photo-link-eligibility.ts');

// Results come from another realm (vm); compare them as plain JSON values.
const plain = (value) => JSON.parse(JSON.stringify(value));
const SECRET = 'golden-test-photo-resume-secret';
const ID = 'aB3dEfGh1234567890ZZ';
const NOW = new Date('2027-03-01T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const REFUSED = { status: 403, body: { error: gate.VENDOR_UPLOAD_REFUSED_ERROR } };
const LOCKED = { status: 409, body: { error: gate.VENDOR_UPLOAD_LOCKED_ERROR } };

const mint = (g, now = NOW, id = ID) =>
  token.mintVendorPhotoResumeToken({ vendorSubmissionId: id, secret: SECRET, now, ...(g === undefined ? {} : { generation: g }) }).token;
const payloadOf = (t) => JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString('utf8'));
/** Signs an arbitrary payload exactly as the module does (domain prefix + HMAC-SHA256 hex). */
const signRaw = (payload) => {
  const seg = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${seg}.${createHmac('sha256', SECRET).update(`vendor-photo-resume:v1:${seg}`).digest('hex')}`;
};

async function authorise(t, doc, now = NOW) {
  const reads = [];
  const result = await gate.authoriseVendorUpload(
    { token: t, pathId: ID, secret: SECRET, now },
    { loadSubmission: async (id) => { reads.push(id); return doc; } },
  );
  return { result: plain(result), reads };
}
const outcome = ({ result }) => (result.ok ? { ok: true, generation: result.generation } : { status: result.status, body: result.body });

test('L1 a generation-0 token is shaped exactly as before (keys e,n,u) and verifies as generation 0', () => {
  for (const t of [mint(undefined), mint(0)]) {
    assert.deepEqual(Object.keys(payloadOf(t)).sort(), ['e', 'n', 'u']);
    const v = plain(token.verifyVendorPhotoResumeToken({ token: t, secret: SECRET, now: NOW }));
    assert.equal(v.ok, true);
    assert.equal(v.generation, 0);
    assert.equal(v.vendorSubmissionId, ID);
  }
});

test('L2 a later generation is signed into the token and cannot be edited', () => {
  const t = mint(3);
  assert.equal(payloadOf(t).g, 3);
  assert.equal(plain(token.verifyVendorPhotoResumeToken({ token: t, secret: SECRET, now: NOW })).generation, 3);
  const [, sig] = t.split('.');
  const edited = `${Buffer.from(JSON.stringify({ ...payloadOf(t), g: 4 }), 'utf8').toString('base64url')}.${sig}`;
  assert.deepEqual(plain(token.verifyVendorPhotoResumeToken({ token: edited, secret: SECRET, now: NOW })), { ok: false, reason: 'bad-signature' });
  const dropped = { ...payloadOf(t) };
  delete dropped.g;
  const strip = `${Buffer.from(JSON.stringify(dropped), 'utf8').toString('base64url')}.${sig}`;
  assert.equal(plain(token.verifyVendorPhotoResumeToken({ token: strip, secret: SECRET, now: NOW })).ok, false, 'dropping g is a tamper too');
});

test('L3 a correctly signed token with a bad g is malformed; minting a bad generation throws', () => {
  const base = { u: ID, e: NOW.getTime() + DAY, n: 'ab'.repeat(16) };
  for (const g of [-1, 1.5, '2', null, true, Number.MAX_SAFE_INTEGER + 1]) {
    const v = plain(token.verifyVendorPhotoResumeToken({ token: signRaw({ ...base, g }), secret: SECRET, now: NOW }));
    assert.deepEqual(v, { ok: false, reason: 'malformed' }, `g=${JSON.stringify(g)}`);
  }
  assert.equal(plain(token.verifyVendorPhotoResumeToken({ token: signRaw({ ...base, g: 0 }), secret: SECRET, now: NOW })).generation, 0);
  for (const g of [-1, 1.5, Number.NaN]) {
    assert.throws(() => mint(g), `mint generation ${g}`);
  }
});

test('L4 stored generation: absent is 0, a non-negative integer is itself, anything else matches no token', () => {
  const vectors = [
    [{}, 0], [{ photoLinkGeneration: undefined }, 0], [{ photoLinkGeneration: null }, 0], [{ photoLinkGeneration: 0 }, 0],
    [{ photoLinkGeneration: 4 }, 4], [{ photoLinkGeneration: -1 }, null], [{ photoLinkGeneration: 1.5 }, null],
    [{ photoLinkGeneration: '2' }, null], [{ photoLinkGeneration: Number.NaN }, null], [null, null],
  ];
  for (const [doc, expected] of vectors) {
    assert.equal(generation.storedPhotoLinkGeneration(doc), expected, JSON.stringify(doc));
  }
  assert.equal(generation.photoLinkIsCurrent(0, {}), true);
  assert.equal(generation.photoLinkIsCurrent(0, { photoLinkGeneration: '0' }), false, 'unreadable stored value fails closed');
  assert.equal(generation.photoLinkIsCurrent(1, { photoLinkGeneration: 2 }), false);
  assert.equal(generation.photoLinkIsCurrent(-1, { photoLinkGeneration: -1 }), false);
  assert.equal(generation.nextPhotoLinkGeneration({}), 1);
  assert.equal(generation.nextPhotoLinkGeneration({ photoLinkGeneration: 4 }), 5);
  assert.equal(generation.nextPhotoLinkGeneration({ photoLinkGeneration: 'x' }), 1);
});

test('L5 upload gate: a superseded link gets the identical 403, the current link passes and carries its generation', async () => {
  const noToken = await authorise(undefined, { status: 'submitted' });
  assert.deepEqual(outcome(noToken), REFUSED);
  assert.deepEqual(noToken.reads, [], 'no token: no read');
  const cases = [
    [mint(0), { status: 'submitted' }, { ok: true, generation: 0 }],
    [mint(0), { status: 'submitted', photoLinkGeneration: 1 }, REFUSED],
    [mint(1), { status: 'submitted', photoLinkGeneration: 1 }, { ok: true, generation: 1 }],
    [mint(1), { status: 'under-review', photoLinkGeneration: 2 }, REFUSED],
    [mint(2), { status: 'submitted', photoLinkGeneration: 1 }, REFUSED],
    [mint(0), { status: 'submitted', photoLinkGeneration: 'x' }, REFUSED],
    [mint(1), { status: 'approved', photoLinkGeneration: 1 }, LOCKED],
    [mint(0), { status: 'rejected', photoLinkGeneration: 1 }, REFUSED],
  ];
  for (const [t, doc, expected] of cases) {
    const got = await authorise(t, doc);
    assert.deepEqual(outcome(got), expected, `token g=${payloadOf(t).g ?? 0} doc ${JSON.stringify(doc)}`);
    if (!got.result.ok && got.result.status === 403) {
      assert.deepEqual(got.result, noToken.result, 'a revoked link is refused byte-identically to no token at all');
    }
  }
});

test('L6 photo page: a superseded link shows the unusable-link state, the current one the upload fields', async () => {
  const state = (t, doc) =>
    resolveVendorPhotoResumeState({ token: t, secret: SECRET, now: NOW, loadSubmission: async () => doc }).then(plain);
  assert.equal((await state(mint(0), { status: 'submitted', photoLinkGeneration: 1 })).kind, 'invalid');
  assert.equal((await state(mint(1), { status: 'submitted', photoLinkGeneration: 1 })).kind, 'upload');
  assert.equal((await state(mint(0), { status: 'submitted' })).kind, 'upload', 'every pre-change record keeps its links');
});

test('L7 resend decision: locked and full refuse with no new generation; otherwise stored + 1', () => {
  const own = (n) => `vendor-marketing/${ID}/product-photo-${n}.png`;
  assert.deepEqual(plain(decidePhotoLinkRotation(ID, { status: 'approved' })), { ok: false, reason: 'locked' });
  assert.deepEqual(plain(decidePhotoLinkRotation(ID, { status: 'rejected', photoLinkGeneration: 2 })), { ok: false, reason: 'locked' });
  assert.deepEqual(
    plain(decidePhotoLinkRotation(ID, { status: 'submitted', productPhoto1Path: own(1), productPhoto2Path: own(2), productPhoto3Path: own(3) })),
    { ok: false, reason: 'full' },
  );
  assert.deepEqual(
    plain(decidePhotoLinkRotation(ID, { status: 'submitted', productPhoto1Path: 'vendor-marketing/other/product-photo-1.png', productPhoto2Path: own(2), productPhoto3Path: own(3) })),
    { ok: true, generation: 1 },
    'a foreign path does not count (P3), so the link is still issued',
  );
  assert.deepEqual(plain(decidePhotoLinkRotation(ID, { status: 'under-review', photoLinkGeneration: 4 })), { ok: true, generation: 5 });
});

test('L8 lifecycle: registration link, resend, resend; only the newest link works, for its full 30 days', async () => {
  const doc = { status: 'submitted' };
  const registrationLink = mint(0);
  assert.equal(outcome(await authorise(registrationLink, doc)).ok, true, 'registration email / success screen link works');

  const first = plain(decidePhotoLinkRotation(ID, doc));
  doc.photoLinkGeneration = first.generation;
  const resent = mint(first.generation);
  assert.deepEqual(outcome(await authorise(registrationLink, doc)), REFUSED, 'the leaked registration link is dead after a resend');
  assert.deepEqual(outcome(await authorise(resent, doc)), { ok: true, generation: 1 });

  const second = plain(decidePhotoLinkRotation(ID, doc));
  doc.photoLinkGeneration = second.generation;
  const resentAgain = mint(second.generation);
  assert.deepEqual(outcome(await authorise(resent, doc)), REFUSED, 'an earlier resend dies too');
  assert.deepEqual(outcome(await authorise(resentAgain, doc)), { ok: true, generation: 2 });

  // A vendor who comes back later with the newest link is not locked out before it expires.
  assert.deepEqual(outcome(await authorise(resentAgain, doc, new Date(NOW.getTime() + 29 * DAY))), { ok: true, generation: 2 });
  assert.deepEqual(outcome(await authorise(resentAgain, doc, new Date(NOW.getTime() + 30 * DAY))), REFUSED, 'expired at 30 days');

  doc.status = 'under-review';
  assert.equal(outcome(await authorise(resentAgain, doc)).ok, true, 'review start does not revoke');
  doc.status = 'approved';
  assert.deepEqual(outcome(await authorise(resentAgain, doc)), LOCKED, 'a decision ends every link');
});
