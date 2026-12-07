// Golden test vectors (vendor-upload-hardening ADR-1 v2): every public vendor upload creates a
// write-once revision object, and the submission's path field (the pointer) moves to it only inside
// the transaction that re-confirms the submission still accepts the upload. Nothing a pointer can name
// changes after the commit. Pure modules and the real handlers, loaded through a tiny TS loader;
// Storage and the Firestore transaction are an in-memory fake world. No network, no Firebase, no live data.
//   node --test scripts/checks/regressions/vendor-upload-promote.test.mjs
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
const promote = load('lib/vendor-upload-promote.ts');
// Results come from another realm (vm); compare them as plain JSON values.
const plain = (value) => JSON.parse(JSON.stringify(value));
const marketingHandler = load('lib/vendor-marketing-upload-handler.ts').handleMarketingAssetUpload;
const proofHandler = load('lib/vendor-proof-of-payment-handler.ts').handleProofOfPaymentUpload;
const handleMarketingAssetUpload = async (input, deps) => plain(await marketingHandler(input, deps));
const handleProofOfPaymentUpload = async (input, deps) => plain(await proofHandler(input, deps));
const { VENDOR_UPLOAD_LOCKED_ERROR } = load('lib/vendor-upload-gate.ts');
const { ownedLogoPath } = load('lib/vendor-listing.ts');
const { ownedProductPhotoPath } = load('lib/vendor-product-photos.ts');

const ID = 'aB3dEfGh1234567890ZZ';
const OTHER = 'zZ9876543210hGfEd3Ba';
const LOGO = `vendor-marketing/${ID}/logo.png`;
const REV = ['0123456789abcdef0123456789abcdef', 'fedcba9876543210fedcba9876543210', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'];
const rev = (i, planned = LOGO) => planned.replace(/\.(\w+)$/, `.${REV[i]}.$1`);
// 8 PNG magic bytes + 'fakebody' / 'otherbod' (16 bytes each); OLD is what the slot held before.
const PNG_A = 'iVBORw0KGgpmYWtlYm9keQ==';
const PNG_B = 'iVBORw0KGgpvdGhlcmJvZA==';
const OLD_BYTES = 'b2xkLWxvZ28tYnl0ZXM=';
const T0 = new Date('2027-03-01T10:00:00Z');
const T1 = new Date('2027-03-01T10:00:01Z');

/**
 * An in-memory bucket plus one submission document. The transaction re-reads `doc` at commit and
 * returns the pointer it replaced. `hooks` model a decision, a resend or a failure landing between
 * steps. `events` is the global order of every Storage and Firestore effect.
 */
function fakeWorld({ doc = { status: 'submitted' }, objects = {}, hooks = {} } = {}) {
  const world = { doc: { ...doc }, objects: new Map(Object.entries(objects)), events: [], cleanupFailures: [] };
  let next = 0;
  world.newRevision = () => REV[next++ % REV.length];
  world.io = {
    createObject: async (p, bytes) => {
      world.events.push(['create', p]);
      if (hooks.onCreate) await hooks.onCreate(world, p);
      if (world.objects.has(p)) throw new Error(`precondition failed: ${p} exists`);
      world.objects.set(p, Buffer.from(bytes).toString('base64'));
    },
    deleteObject: async (p) => {
      world.events.push(['delete', p]);
      if (hooks.onDelete) await hooks.onDelete(world, p);
      world.objects.delete(p);
    },
    commitIfUploadable: async (id, patch, pathField) => {
      if (hooks.beforeCommit) await hooks.beforeCommit(world);
      const s = world.doc.status;
      const ok = s !== 'approved' && s !== 'rejected' && !world.doc.revoked;
      if (!ok) {
        world.events.push(['refuse', id]);
        return { committed: false };
      }
      const previousPath = world.doc[pathField];
      Object.assign(world.doc, patch);
      world.events.push(['commit', patch[pathField]]);
      if (hooks.afterCommit) await hooks.afterCommit(world);
      return { committed: true, previousPath };
    },
    reportCleanupFailure: (p, error) => { world.cleanupFailures.push([p, String(error && error.message)]); },
  };
  world.pointedBytes = (field = 'logoPath') => world.objects.get(world.doc[field]);
  return world;
}

const marketingInput = (fileBase64 = PNG_A) => ({
  submissionId: ID, assetSlot: 'logo', fileName: 'logo.png', mimeType: 'image/png', sizeBytes: 16, fileBase64,
});

function deps(world, sink, now = T0) {
  return {
    now, rateLimitKey: 'vendor-marketing-ip:203.0.113.7', getPriorAttempts: () => [], recordAttempt: noop,
    submissionExists: async () => true, uploadFile: sink.uploadFile, updateSubmission: sink.updateSubmission,
  };
}
const sinkFor = (world, newRevision = world.newRevision) => promote.createVersionedUploadSink(world.io, newRevision);

test('V1 revision path: same folder and slot, 32 lowercase hex before the extension, nothing else', () => {
  assert.equal(promote.revisionedAssetPath(LOGO, REV[0]), `vendor-marketing/${ID}/logo.${REV[0]}.png`);
  assert.equal(
    promote.revisionedAssetPath(`vendor-proofs/${ID}/proof-of-payment.pdf`, REV[1]),
    `vendor-proofs/${ID}/proof-of-payment.${REV[1]}.pdf`,
  );
  for (const bad of ['', REV[0].toUpperCase(), REV[0].slice(1), `${REV[0]}0`, '../x']) {
    assert.throws(() => promote.revisionedAssetPath(LOGO, bad), `revision ${JSON.stringify(bad)}`);
  }
  assert.throws(() => promote.revisionedAssetPath(rev(0), REV[1]), 'a revision is never revisioned again');
  assert.throws(() => promote.revisionedAssetPath(`vendor-marketing/${ID}/logo`, REV[0]), 'no extension');
  assert.throws(() => promote.revisionedAssetPath(`vendor-marketing/${ID}/logo.exe`, REV[0]), 'unknown extension');
});

test('V2 same-slot test gates the post-commit delete: own legacy or revision only', () => {
  const yes = [LOGO, `vendor-marketing/${ID}/logo.jpg`, rev(0), `vendor-marketing/${ID}/logo.${REV[2]}.webp`];
  const no = [
    `vendor-marketing/${OTHER}/logo.png`, `vendor-marketing/${OTHER}/logo.${REV[0]}.png`,
    `vendor-marketing/${ID}/product-photo-1.png`, `vendor-marketing/${ID}/logo.${REV[0].toUpperCase()}.png`,
    `vendor-marketing/${ID}/logo.${REV[0].slice(1)}.png`, `vendor-marketing/${ID}/logo.png/x`,
    `vendor-marketing/${ID}/logo.png.exe`, `vendor-marketing/${ID}/logo.${REV[0]}.png.${REV[1]}.png`,
    `vendor-marketing/${ID}/../${OTHER}/logo.png`, `vendor-marketing/${ID}/logos.png`, ` ${LOGO}`, '', null, 42,
  ];
  for (const p of yes) assert.equal(promote.isSameSlotObject(LOGO, p), true, p);
  for (const p of no) assert.equal(promote.isSameSlotObject(LOGO, p), false, String(p));
});

test('V3 ownership accepts the vendor own revision objects and still refuses everything else', () => {
  assert.equal(ownedLogoPath(ID, LOGO), LOGO, 'legacy logo still owned');
  assert.equal(ownedLogoPath(ID, rev(0)), rev(0), 'revision logo owned');
  assert.equal(ownedLogoPath(ID, `vendor-marketing/${ID}/logo.${REV[1]}.webp`), `vendor-marketing/${ID}/logo.${REV[1]}.webp`);
  for (const p of [
    `vendor-marketing/${OTHER}/logo.${REV[0]}.png`, `vendor-marketing/${ID}/logo.${REV[0].toUpperCase()}.png`,
    `vendor-marketing/${ID}/logo.${REV[0].slice(2)}.png`, `vendor-marketing/${ID}/logo.${REV[0]}.gif`,
    `vendor-marketing/${ID}/logo.${REV[0]}.png.exe`, `vendor-marketing/${ID}/logo.${REV[0]}.${REV[1]}.png`,
    `vendor-marketing/${ID}/product-photo-1.${REV[0]}.png`, `vendor-proofs/${ID}/logo.${REV[0]}.png`,
  ]) {
    assert.equal(ownedLogoPath(ID, p), null, p);
  }
  const photo = (n, r = REV[0], id = ID) => `vendor-marketing/${id}/product-photo-${n}.${r}.png`;
  assert.equal(ownedProductPhotoPath(ID, 2, photo(2)), photo(2));
  assert.equal(ownedProductPhotoPath(ID, 2, `vendor-marketing/${ID}/product-photo-2.jpg`), `vendor-marketing/${ID}/product-photo-2.jpg`);
  assert.equal(ownedProductPhotoPath(ID, 1, photo(2)), null, 'slot 2 object in slot 1');
  assert.equal(ownedProductPhotoPath(ID, 1, photo(1, REV[0], OTHER)), null, 'another vendor');
  assert.equal(ownedProductPhotoPath(ID, 1, photo(1, 'ABCDEF0123456789abcdef0123456789')), null, 'uppercase revision');
});

test('V4 undecided: one create-only write to a new revision, the pointer moves to it in the commit, the old object goes', async () => {
  const world = fakeWorld({ doc: { status: 'submitted', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES } });
  const result = await handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world)));
  assert.deepEqual(result, { status: 202, body: { accepted: true } });
  assert.deepEqual(world.events, [['create', rev(0)], ['commit', rev(0)], ['delete', LOGO]]);
  assert.equal(world.doc.logoPath, rev(0));
  assert.equal(world.pointedBytes(), PNG_A);
  assert.equal(new Date(world.doc.logoUploadedAt).toISOString(), T0.toISOString());
  assert.deepEqual([...world.objects.keys()], [rev(0)], 'exactly one object for the slot');
});

test('V5 decision lands while the bytes are written: 409, pointer and old object untouched, own object removed', async () => {
  for (const decided of ['approved', 'rejected']) {
    const world = fakeWorld({
      doc: { status: 'under-review', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES },
      hooks: { onCreate: (w) => { w.doc.status = decided; } },
    });
    const result = await handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world)));
    assert.deepEqual(result, { status: 409, body: { error: VENDOR_UPLOAD_LOCKED_ERROR } }, decided);
    assert.equal(world.doc.logoPath, LOGO, decided);
    assert.equal(world.pointedBytes(), OLD_BYTES, `${decided}: the decided asset is exactly what the committee saw`);
    assert.deepEqual([...world.objects.keys()], [LOGO], `${decided}: the refused revision is gone`);
  }
});

test('V6 (Codex 1) a decision or resend committing right after the upload changes nothing the pointer names', async () => {
  for (const late of ['approve', 'resend']) {
    let atDecision = null;
    const world = fakeWorld({
      doc: { status: 'under-review', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES },
      hooks: {
        afterCommit: (w) => {
          if (late === 'approve') w.doc.status = 'approved';
          else w.doc.revoked = true;
          atDecision = { pointer: w.doc.logoPath, bytes: w.pointedBytes(), events: w.events.length };
        },
      },
    });
    const result = await handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world)));
    assert.equal(result.status, 202, late);
    assert.equal(world.doc.logoPath, atDecision.pointer, `${late}: pointer unchanged after the decision`);
    assert.equal(world.pointedBytes(), atDecision.bytes, `${late}: the pointed bytes are exactly what the decision saw`);
    const after = world.events.slice(atDecision.events);
    assert.ok(after.every(([kind, p]) => kind === 'delete' && p !== world.doc.logoPath), `${late}: after the decision only an unreferenced object may be deleted, got ${JSON.stringify(after)}`);
  }
});

test('V7 (Codex 2) two uploads to one slot: the pointer, its bytes and its timestamp are all the LAST commit', async () => {
  const world = fakeWorld({ doc: { status: 'submitted', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES } });
  // A commits first, B second; A's post-commit work is held until B has finished entirely.
  let releaseA;
  const aHeld = new Promise((resolve) => { releaseA = resolve; });
  let commits = 0;
  world.io.commitIfUploadable = ((inner) => async (id, patch, field) => {
    const mine = ++commits;
    const outcome = await inner(id, patch, field);
    if (mine === 1) await aHeld;
    return outcome;
  })(world.io.commitIfUploadable);
  const sinkA = sinkFor(world, () => REV[0]);
  const sinkB = sinkFor(world, () => REV[1]);
  const gateB = (sink) => ({
    uploadFile: sink.uploadFile,
    updateSubmission: async (...args) => { while (commits < 1) await new Promise((r) => setImmediate(r)); return sink.updateSubmission(...args); },
  });
  const runA = handleMarketingAssetUpload(marketingInput(PNG_A), deps(world, sinkA, T0));
  const runB = handleMarketingAssetUpload(marketingInput(PNG_B), deps(world, gateB(sinkB), T1)).then((r) => { releaseA(); return r; });
  const [a, b] = await Promise.all([runA, runB]);
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  const commitOrder = world.events.filter((e) => e[0] === 'commit').map((e) => e[1]);
  assert.deepEqual(commitOrder, [rev(0), rev(1)], 'A committed before B');
  assert.equal(world.doc.logoPath, rev(1), 'the pointer is the last commit');
  assert.equal(world.pointedBytes(), PNG_B, 'and its bytes are the last upload');
  assert.equal(new Date(world.doc.logoUploadedAt).toISOString(), T1.toISOString(), 'and so is its timestamp');
  assert.deepEqual([...world.objects.keys()].sort(), [rev(1)], 'the old and the superseded revision are gone');
});

test('V8 (Codex 3) a failing cleanup after the commit never changes the answer or the pointer', async () => {
  const world = fakeWorld({
    doc: { status: 'submitted', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES },
    hooks: { onDelete: () => { throw new Error('storage down'); } },
  });
  const result = await handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world)));
  assert.deepEqual(result, { status: 202, body: { accepted: true } });
  assert.equal(world.doc.logoPath, rev(0));
  assert.equal(world.pointedBytes(), PNG_A, 'the pointer names an object that exists and holds the upload');
  assert.deepEqual(world.cleanupFailures.map((f) => f[0]), [LOGO], 'the failure is reported');
});

test('V9 (Codex 3) a first upload always points at an object that exists', async () => {
  const world = fakeWorld({ doc: { status: 'submitted' } });
  const result = await handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world)));
  assert.equal(result.status, 202);
  assert.equal(world.pointedBytes(), PNG_A);
  assert.deepEqual(world.events, [['create', rev(0)], ['commit', rev(0)]], 'nothing to clean up, nothing deleted');
});

test('V10 (Codex 4) a refused upload whose cleanup fails still answers 409 and reports the leftover', async () => {
  const world = fakeWorld({
    doc: { status: 'under-review', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES },
    hooks: { onCreate: (w) => { w.doc.status = 'approved'; }, onDelete: () => { throw new Error('storage down'); } },
  });
  const result = await handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world)));
  assert.deepEqual(result, { status: 409, body: { error: VENDOR_UPLOAD_LOCKED_ERROR } });
  assert.equal(world.doc.logoPath, LOGO);
  assert.equal(world.pointedBytes(), OLD_BYTES);
  assert.deepEqual(world.cleanupFailures.map((f) => f[0]), [rev(0)]);
});

test('V11 a throwing transaction propagates and deletes nothing (its outcome may be unknown)', async () => {
  const world = fakeWorld({ doc: { status: 'submitted', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES } });
  world.io.commitIfUploadable = async () => { throw new Error('contention'); };
  await assert.rejects(handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world))), /contention/);
  assert.equal(world.events.some((e) => e[0] === 'delete'), false, 'no delete: the pointer might name either object');
  assert.equal(world.objects.get(LOGO), OLD_BYTES);
});

test('V12 a failing create propagates, commits nothing and deletes nothing', async () => {
  const world = fakeWorld({ doc: { status: 'submitted', logoPath: LOGO }, objects: { [LOGO]: OLD_BYTES, [rev(0)]: 'c3F1YXR0ZXI=' } });
  await assert.rejects(handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world))), /precondition/);
  assert.equal(world.events.some((e) => e[0] === 'commit' || e[0] === 'delete'), false);
  assert.equal(world.objects.get(rev(0)), 'c3F1YXR0ZXI=', 'an existing object of that name is never replaced');
  assert.equal(world.doc.logoPath, LOGO);
});

test('V13 the post-commit delete never touches another vendor, another slot or a non-path pointer', async () => {
  const foreign = [`vendor-marketing/${OTHER}/logo.png`, `vendor-marketing/${ID}/product-photo-1.png`, `vendor-proofs/${ID}/logo.png`, 42, null];
  for (const previous of foreign) {
    const world = fakeWorld({ doc: { status: 'submitted', logoPath: previous }, objects: typeof previous === 'string' ? { [previous]: OLD_BYTES } : {} });
    const result = await handleMarketingAssetUpload(marketingInput(), deps(world, sinkFor(world)));
    assert.equal(result.status, 202, String(previous));
    assert.equal(world.events.some((e) => e[0] === 'delete'), false, `${previous}: never deleted`);
    assert.equal(world.doc.logoPath, rev(0));
  }
});

test('V14 proof of payment: the same write-once revision and pointer swap, pdf included', async () => {
  const proof = `vendor-proofs/${ID}/proof-of-payment.png`;
  const world = fakeWorld({ doc: { status: 'submitted', proofOfPaymentPath: proof }, objects: { [proof]: OLD_BYTES } });
  const input = { submissionId: ID, fileName: 'proof.png', mimeType: 'image/png', sizeBytes: 16, fileBase64: PNG_A };
  const result = await handleProofOfPaymentUpload(input, deps(world, sinkFor(world)));
  assert.deepEqual(result, { status: 202, body: { accepted: true } });
  assert.equal(world.doc.proofOfPaymentPath, rev(0, proof));
  assert.equal(world.pointedBytes('proofOfPaymentPath'), PNG_A);
  assert.deepEqual([...world.objects.keys()], [rev(0, proof)]);

  const raced = fakeWorld({ doc: { status: 'submitted', proofOfPaymentPath: proof }, objects: { [proof]: OLD_BYTES }, hooks: { onCreate: (w) => { w.doc.status = 'approved'; } } });
  const racedResult = await handleProofOfPaymentUpload(input, deps(raced, sinkFor(raced)));
  assert.deepEqual(racedResult, { status: 409, body: { error: VENDOR_UPLOAD_LOCKED_ERROR } });
  assert.equal(raced.doc.proofOfPaymentPath, proof);
  assert.deepEqual([...raced.objects.keys()], [proof]);
});

test('V15 regression: an unknown id is still answered 202 by the handler with no Storage call', async () => {
  const world = fakeWorld();
  const result = await handleMarketingAssetUpload(marketingInput(), { ...deps(world, sinkFor(world)), submissionExists: async () => false });
  assert.deepEqual(result, { status: 202, body: { accepted: true } });
  assert.deepEqual(world.events, []);
});

test('V16 one sink per request; a commit must point the path field at this upload', async () => {
  const world = fakeWorld();
  await assert.rejects(sinkFor(world).updateSubmission(ID, { logoPath: LOGO }, 'logoPath'), 'commit before upload');
  const used = sinkFor(world);
  const stored = await used.uploadFile({ storagePath: LOGO }, PNG_A, 'image/png');
  assert.equal(stored, rev(0));
  await assert.rejects(used.uploadFile({ storagePath: LOGO }, PNG_B, 'image/png'), 'second upload');
  await assert.rejects(used.updateSubmission(ID, { logoPath: LOGO }, 'logoPath'), 'patch naming the planned path');
  await assert.rejects(used.updateSubmission(ID, { logoPath: rev(0) }), 'no path field');
});
