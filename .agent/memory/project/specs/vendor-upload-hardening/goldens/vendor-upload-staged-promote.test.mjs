// Golden test vectors (vendor-upload-hardening ADR-1): the staged promote-in-transaction for public
// vendor uploads, restored from bef9927dc for BOTH upload handlers. Pure modules only, loaded through
// a tiny TS loader; Storage and the Firestore transaction are an in-memory fake world. No network,
// no Firebase, no live data.
//   node --test scripts/checks/regressions/vendor-upload-staged-promote.test.mjs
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
const LOGO = `vendor-marketing/${ID}/logo.png`;
// 8 PNG magic bytes + 'fakebody' (16 bytes) and a second, different PNG (8 + 'otherbod').
const PNG_A = 'iVBORw0KGgpmYWtlYm9keQ==';
const PNG_B = 'iVBORw0KGgpvdGhlcmJvZA==';
const OLD_BYTES = 'b2xkLWxvZ28tYnl0ZXM='; // what the real object held before the upload
const NONCES = ['0123456789abcdef0123456789abcdef', 'fedcba9876543210fedcba9876543210', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'];

/** An in-memory bucket plus one submission document; the transaction re-reads `doc` at commit. */
function fakeWorld({ status = 'submitted', objects = {}, hooks = {} } = {}) {
  const world = {
    doc: { status },
    objects: new Map(Object.entries(objects)),
    log: [],
    fieldWrites: [],
  };
  let nonce = 0;
  world.newNonce = () => NONCES[nonce++ % NONCES.length];
  world.io = {
    saveObject: async (p, bytes) => {
      world.log.push(['save', p]);
      if (hooks.onSave) await hooks.onSave(world, p);
      world.objects.set(p, Buffer.from(bytes).toString('base64'));
    },
    moveObject: async (from, to) => {
      world.log.push(['move', from, to]);
      if (hooks.onMove) await hooks.onMove(world, from, to);
      if (!world.objects.has(from)) throw new Error(`no such object ${from}`);
      world.objects.set(to, world.objects.get(from));
      world.objects.delete(from);
    },
    deleteObject: async (p) => {
      world.log.push(['delete', p]);
      world.objects.delete(p);
    },
    commitIfUploadable: async (id, patch) => {
      world.log.push(['commit', id]);
      if (hooks.onCommit) await hooks.onCommit(world);
      const s = world.doc.status;
      if (s === 'approved' || s === 'rejected') return false;
      Object.assign(world.doc, patch);
      world.fieldWrites.push(patch);
      return true;
    },
  };
  world.stagingLeft = () => [...world.objects.keys()].filter((k) => promote.isStagingPath(k));
  return world;
}

const marketingInput = (fileBase64 = PNG_A) => ({
  submissionId: ID, assetSlot: 'logo', fileName: 'logo.png', mimeType: 'image/png', sizeBytes: 16, fileBase64,
});
const proofInput = () => ({ submissionId: ID, fileName: 'proof.png', mimeType: 'image/png', sizeBytes: 16, fileBase64: PNG_A });

function handlerDeps(world, sink, now = new Date('2027-03-01T10:00:00Z')) {
  return {
    now,
    rateLimitKey: 'vendor-marketing-ip:203.0.113.7',
    getPriorAttempts: () => [],
    recordAttempt: noop,
    submissionExists: async () => true,
    uploadFile: sink.uploadFile,
    updateSubmission: sink.updateSubmission,
  };
}

test('S1 staging path: same folder, 32-hex nonce, never a planned or owned path', () => {
  const staging = promote.stagingPathFor(LOGO, NONCES[0]);
  assert.equal(staging, `${LOGO}.staging-${NONCES[0]}`);
  assert.ok(staging.startsWith(`vendor-marketing/${ID}/`), 'stays under the vendor folder (purge-by-prefix still finds it)');
  assert.equal(promote.isStagingPath(staging), true);
  assert.equal(promote.isStagingPath(LOGO), false);
  for (const bad of ['', 'ABCDEF0123456789abcdef0123456789', '0123', `${NONCES[0]}0`, '../x']) {
    assert.throws(() => promote.stagingPathFor(LOGO, bad), `nonce ${JSON.stringify(bad)}`);
  }
  assert.throws(() => promote.stagingPathFor(staging, NONCES[1]), 'a staging path is never re-staged');
  assert.equal(ownedLogoPath(ID, staging), null, 'a staging object can never be listed as the logo');
  const photoStaging = promote.stagingPathFor(`vendor-marketing/${ID}/product-photo-1.png`, NONCES[0]);
  assert.equal(ownedProductPhotoPath(ID, 1, photoStaging), null, 'nor counted as a product photo');
});

test('S2 undecided: staged, committed in the transaction, then promoted; nothing left behind', async () => {
  const world = fakeWorld({ objects: { [LOGO]: OLD_BYTES } });
  const sink = promote.createStagedUploadSink(world.io, world.newNonce);
  const result = await handleMarketingAssetUpload(marketingInput(), handlerDeps(world, sink));
  assert.deepEqual(result, { status: 202, body: { accepted: true } });
  assert.equal(world.objects.get(LOGO), PNG_A, 'the real object holds the new bytes');
  assert.deepEqual(world.stagingLeft(), []);
  assert.deepEqual(world.log.map((e) => e[0]), ['save', 'commit', 'move'], 'stage, commit, promote: in that order');
  assert.ok(world.log.filter((e) => e[0] === 'save').every((e) => promote.isStagingPath(e[1])), 'bytes are only ever saved to a staging object');
  assert.equal(world.fieldWrites.length, 1);
  assert.equal(world.doc.logoPath, LOGO, 'the field names the real path, never the staging path');
});

test('S3 decision lands after staging, before the commit: 409, real object and fields untouched, staging discarded', async () => {
  for (const decided of ['approved', 'rejected']) {
    const world = fakeWorld({
      objects: { [LOGO]: OLD_BYTES },
      hooks: { onSave: (w) => { w.doc.status = decided; } },
    });
    const sink = promote.createStagedUploadSink(world.io, world.newNonce);
    const result = await handleMarketingAssetUpload(marketingInput(), handlerDeps(world, sink));
    assert.deepEqual(result, { status: 409, body: { error: VENDOR_UPLOAD_LOCKED_ERROR } }, decided);
    assert.equal(world.objects.get(LOGO), OLD_BYTES, `${decided}: the decided asset is exactly what the committee saw`);
    assert.deepEqual(world.stagingLeft(), [], `${decided}: no orphaned staging object`);
    assert.equal(world.fieldWrites.length, 0, `${decided}: no field written`);
    assert.equal(world.log.some((e) => e[0] === 'move'), false, `${decided}: never promoted`);
  }
});

test('S4 first upload refused mid-flight leaves no object at all (no orphan, no dangling field)', async () => {
  const world = fakeWorld({ hooks: { onCommit: (w) => { w.doc.status = 'approved'; } } });
  const sink = promote.createStagedUploadSink(world.io, world.newNonce);
  const result = await handleMarketingAssetUpload(marketingInput(), handlerDeps(world, sink));
  assert.equal(result.status, 409);
  assert.equal(world.objects.size, 0);
  assert.equal(world.doc.logoPath, undefined);
});

test('S5 proof-of-payment handler: same staged promote, same 409 on a mid-flight decision', async () => {
  const proofPath = `vendor-proofs/${ID}/proof-of-payment.png`;
  const ok = fakeWorld();
  const okResult = await handleProofOfPaymentUpload(proofInput(), handlerDeps(ok, promote.createStagedUploadSink(ok.io, ok.newNonce)));
  assert.deepEqual(okResult, { status: 202, body: { accepted: true } });
  assert.equal(ok.objects.get(proofPath), PNG_A);
  assert.deepEqual(ok.stagingLeft(), []);
  assert.equal(ok.doc.proofOfPaymentPath, proofPath);

  const raced = fakeWorld({ objects: { [proofPath]: OLD_BYTES }, hooks: { onSave: (w) => { w.doc.status = 'approved'; } } });
  const racedResult = await handleProofOfPaymentUpload(proofInput(), handlerDeps(raced, promote.createStagedUploadSink(raced.io, raced.newNonce)));
  assert.deepEqual(racedResult, { status: 409, body: { error: VENDOR_UPLOAD_LOCKED_ERROR } });
  assert.equal(raced.objects.get(proofPath), OLD_BYTES);
  assert.deepEqual(raced.stagingLeft(), []);
  assert.equal(raced.fieldWrites.length, 0);
});

test('S6 regression: an unknown id is still answered 202 by the handler with no Storage call (existence-blind)', async () => {
  const world = fakeWorld();
  const sink = promote.createStagedUploadSink(world.io, world.newNonce);
  const deps = { ...handlerDeps(world, sink), submissionExists: async () => false };
  assert.deepEqual(await handleMarketingAssetUpload(marketingInput(), deps), { status: 202, body: { accepted: true } });
  assert.deepEqual(world.log, []);
});

test('S7 two concurrent uploads to one slot: distinct staging objects, neither discards the other, nothing left behind', async () => {
  const world = fakeWorld({ objects: { [LOGO]: OLD_BYTES } });
  // Interleave: A stages, B stages, A commits, B commits, B promotes, A promotes.
  const gate = {};
  const opened = (name) => new Promise((resolve) => { gate[name] = resolve; });
  const aCommitted = opened('aCommitted');
  const bPromoted = opened('bPromoted');
  const sinkA = promote.createStagedUploadSink(world.io, () => NONCES[0]);
  const sinkB = promote.createStagedUploadSink(world.io, () => NONCES[1]);
  const wrap = (sink, before) => ({
    uploadFile: sink.uploadFile,
    updateSubmission: async (id, patch) => { await before(); return sink.updateSubmission(id, patch); },
  });
  const runA = handleMarketingAssetUpload(marketingInput(PNG_A), handlerDeps(world, wrap(sinkA, async () => {})));
  const runB = handleMarketingAssetUpload(
    marketingInput(PNG_B),
    handlerDeps(world, wrap(sinkB, async () => { await aCommitted; }), new Date('2027-03-01T10:00:01Z')),
  );
  // Hold A's promote until B has promoted, so the promote order is the reverse of the commit order.
  const originalMove = world.io.moveObject;
  world.io.moveObject = async (from, to) => {
    if (from.endsWith(NONCES[0])) { gate.aCommitted(); await bPromoted; }
    await originalMove(from, to);
    if (from.endsWith(NONCES[1])) gate.bPromoted();
  };
  const [a, b] = await Promise.all([runA, runB]);
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  const saves = world.log.filter((e) => e[0] === 'save').map((e) => e[1]);
  assert.equal(new Set(saves).size, 2, 'each upload has its own staging object');
  assert.deepEqual(world.stagingLeft(), [], 'no orphaned staging object');
  assert.ok([PNG_A, PNG_B].includes(world.objects.get(LOGO)), 'the real object holds one of the two uploads, never a mix or nothing');
  assert.equal(world.doc.logoPath, LOGO);
  assert.equal(world.log.filter((e) => e[0] === 'delete').length, 0, 'a successful upload never deletes anything');
});

test('S8 a failing Storage save propagates, commits nothing and discards the staging object', async () => {
  const world = fakeWorld({ objects: { [LOGO]: OLD_BYTES } });
  world.io.saveObject = async (p) => { world.log.push(['save', p]); world.objects.set(p, 'partial'); throw new Error('storage down'); };
  const sink = promote.createStagedUploadSink(world.io, world.newNonce);
  await assert.rejects(handleMarketingAssetUpload(marketingInput(), handlerDeps(world, sink)), /storage down/);
  assert.equal(world.log.some((e) => e[0] === 'commit'), false);
  assert.deepEqual(world.stagingLeft(), []);
  assert.equal(world.objects.get(LOGO), OLD_BYTES);
});

test('S9 a failing transaction propagates, never promotes and discards the staging object', async () => {
  const world = fakeWorld({ objects: { [LOGO]: OLD_BYTES } });
  world.io.commitIfUploadable = async () => { throw new Error('contention'); };
  const sink = promote.createStagedUploadSink(world.io, world.newNonce);
  await assert.rejects(handleMarketingAssetUpload(marketingInput(), handlerDeps(world, sink)), /contention/);
  assert.equal(world.log.some((e) => e[0] === 'move'), false);
  assert.deepEqual(world.stagingLeft(), []);
  assert.equal(world.objects.get(LOGO), OLD_BYTES);
});

test('S10 a failing promote propagates and discards the staging object', async () => {
  const world = fakeWorld({ objects: { [LOGO]: OLD_BYTES }, hooks: { onMove: () => { throw new Error('move failed'); } } });
  const sink = promote.createStagedUploadSink(world.io, world.newNonce);
  await assert.rejects(handleMarketingAssetUpload(marketingInput(), handlerDeps(world, sink)), /move failed/);
  assert.deepEqual(world.stagingLeft(), []);
});

test('S11 one sink per request: commit before staging, or a second staging, is refused loudly', async () => {
  const world = fakeWorld();
  const fresh = promote.createStagedUploadSink(world.io, world.newNonce);
  await assert.rejects(fresh.updateSubmission(ID, { logoPath: LOGO }));
  const used = promote.createStagedUploadSink(world.io, world.newNonce);
  await used.uploadFile({ storagePath: LOGO }, PNG_A, 'image/png');
  await assert.rejects(used.uploadFile({ storagePath: LOGO }, PNG_B, 'image/png'));
});
