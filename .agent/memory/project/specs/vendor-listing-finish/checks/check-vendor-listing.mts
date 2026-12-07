// Contract check for vendor-listing-finish F1 (paid vendor listing). Loads the REAL modules from
// the tree under test and drives them with injected fakes: an in-memory Sanity client, an
// in-memory logo reader, the repo's own payments QA harness (in-memory Firestore, stubbed
// firebase-admin) for the payment notification and the admin route, groq-js for the public
// queries, and next/image getImageProps with the repo's own image loader for the logo srcset.
// Usage (from the tree that holds the code):
//   npx tsx [--tsconfig <root>/tsconfig.json] <this file> --check <name> [--root <dir>]
//   names: gate | publish | refresh | status | ownership | refresh-audit | admin | query | logo | webhook | route
// Read-only: no server, no build, no network, no child processes, no real Firestore or Sanity.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const rootFlag = process.argv.indexOf('--root');
const ROOT = rootFlag > 0 ? process.argv[rootFlag + 1] : process.cwd();
const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDENS = join(HERE, '..', 'goldens');
const args = process.argv.slice(2);
const which = args[args.indexOf('--check') + 1] ?? '';

// Sanity URL building needs a project id; a fixed fake one, set before any repo module loads.
process.env.NEXT_PUBLIC_SANITY_PROJECT_ID = process.env.NEXT_PUBLIC_SANITY_PROJECT_ID || 'fakeproj';
process.env.NEXT_PUBLIC_SANITY_DATASET = process.env.NEXT_PUBLIC_SANITY_DATASET || 'production';

const failures: string[] = [];
const fail = (c: string, msg: string) => failures.push(`${c}: ${msg}`);
const ok = (c: string, cond: unknown, msg: string) => {
  if (!cond) fail(c, msg);
};
// CJS require rooted in the tree under test, so the harness Module._load stubs apply to every
// '@/...' import the repo modules make.
const req = createRequire(join(ROOT, 'lib', '__check__.ts'));
const load = (rel: string): any => req(join(ROOT, rel)); // repo module shapes are what this check verifies
const readJson = (name: string): any => JSON.parse(readFileSync(join(GOLDENS, name), 'utf8')); // golden data

/** Path of the first undefined value anywhere in a plain value, or null. */
function undefinedPath(value: unknown, path = '$'): string | null {
  if (value === undefined) return path;
  if (Buffer.isBuffer(value) || value instanceof Date || value === null || typeof value !== 'object') return null;
  if (typeof (value as { toMillis?: unknown }).toMillis === 'function') return null;
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    const found = undefinedPath(inner, `${path}.${key}`);
    if (found) return found;
  }
  return null;
}

// ---- fakes -----------------------------------------------------------------------------------

const PIPELINE = new Set(['name', 'country', 'website', 'bio', 'logo', 'listingPaid']);
const ASSET_ID = 'image-abc123-600x300-png';
const LOGO_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

interface Call { op: string; args: any[] } // recorded call args, compared structurally

function fakeSanity(existing: Record<string, any> = {}, opts: { uploadFails?: boolean; dims?: [number, number] } = {}) {
  const calls: Call[] = [];
  const docs: Record<string, any> = { ...existing };
  return {
    calls,
    docs,
    client: {
      async getDocument(id: string) {
        calls.push({ op: 'getDocument', args: [id] });
        return docs[id] ?? null;
      },
      async createIfNotExists(doc: any) {
        calls.push({ op: 'createIfNotExists', args: [doc] });
        if (!docs[doc._id]) docs[doc._id] = doc;
        return doc;
      },
      async patch(id: string, set: Record<string, unknown>, unset: readonly string[]) {
        calls.push({ op: 'patch', args: [id, set, [...unset]] });
        return { _id: id };
      },
      async uploadImage(data: Buffer, options: { filename: string; contentType: string }) {
        calls.push({ op: 'uploadImage', args: [data, options] });
        if (opts.uploadFails) throw new Error('upload refused');
        const [width, height] = opts.dims ?? [600, 300];
        return { _id: ASSET_ID, metadata: { dimensions: { width, height } } };
      },
    },
  };
}

type LogoMode = 'ok' | 'null' | 'throws' | 'svg';
function fakeLogo(mode: LogoMode = 'ok') {
  const reads: string[] = [];
  const calls: Array<[string, unknown]> = [];
  return {
    reads,
    calls,
    readLogo: async (path: string, submissionId?: unknown) => {
      reads.push(path);
      calls.push([path, submissionId]);
      if (mode === 'throws') throw new Error('storage down');
      if (mode === 'null') return null;
      return { data: LOGO_BYTES, contentType: mode === 'svg' ? 'image/svg+xml' : 'image/png' };
    },
  };
}

const NOW = new Date('2026-12-07T08:00:00Z');

function submission(over: Record<string, unknown> = {}) {
  return {
    id: 'sub-1',
    status: 'approved',
    paymentReceived: true,
    deployEnv: 'live',
    marketingPermission: 'full',
    businessName: 'Alpha Orchids (Pty) Ltd',
    tradingName: 'Alpha Orchids',
    countryOfBusinessRegistration: 'South Africa',
    website: 'https://alpha.example.invalid',
    bio: 'We grow species orchids for collectors across the Western Cape and beyond.',
    logoPath: 'vendor-marketing/sub-1/logo.png',
    ...over,
  };
}

// ---- gate ------------------------------------------------------------------------------------

function checkGate() {
  const m = load('lib/vendor-listing.ts');
  const golden = readJson('gate-vectors.json');
  for (const fn of ['listingRefusal', 'isVendorListingEligible', 'isVendorListingCandidate', 'isVendorListingPaid']) {
    ok('gate', typeof m[fn] === 'function', `lib/vendor-listing.ts must export ${fn}`);
  }
  if (failures.length) return;
  ok('gate', m.LISTING_ELIGIBILITY_BASIS !== 'approved', 'LISTING_ELIGIBILITY_BASIS still says approved-only');
  for (const v of golden.vectors) {
    const refusal = m.listingRefusal(v.input);
    ok('gate', refusal === v.refusal, `${v.name}: listingRefusal ${JSON.stringify(refusal)} != ${JSON.stringify(v.refusal)}`);
    ok('gate', m.isVendorListingEligible(v.input) === v.eligible, `${v.name}: isVendorListingEligible != ${v.eligible}`);
    ok('gate', m.isVendorListingCandidate(v.input) === v.candidate, `${v.name}: isVendorListingCandidate != ${v.candidate}`);
  }
  ok('gate', m.isVendorListingPaid({ paymentReceived: true }) === true, 'paymentReceived true is paid');
  ok('gate', m.isVendorListingPaid({ paymentReceived: 1 }) === false, 'paymentReceived 1 is not paid');
}

// ---- publish ---------------------------------------------------------------------------------

async function publish(sub: any, sanity: ReturnType<typeof fakeSanity>, logo: ReturnType<typeof fakeLogo>, ack = false) {
  const m = load('lib/vendor-listing.ts');
  return m.publishVendorListing(
    { sanity: sanity.client, readLogo: logo.readLogo, now: NOW },
    { submission: sub, acknowledgeNoConsent: ack, actor: 'admin@example.invalid' },
  );
}

async function checkPublish() {
  const C = 'publish';
  // Refusals touch nothing.
  for (const [name, sub, reason] of [
    ['unpaid', submission({ paymentReceived: false }), 'not-paid'],
    ['beta record', submission({ deployEnv: 'beta' }), 'test-record'],
    ['not approved', submission({ status: 'under-review' }), 'not-approved'],
    ['no consent', submission({ marketingPermission: undefined }), 'consent-missing'],
  ] as const) {
    const s = fakeSanity();
    const l = fakeLogo();
    const r = await publish(sub, s, l);
    ok(C, r.ok === false && r.reason === reason, `${name}: expected refusal ${reason}, got ${JSON.stringify(r)}`);
    ok(C, s.calls.length === 0, `${name}: refusal made Sanity calls ${JSON.stringify(s.calls.map((c) => c.op))}`);
    ok(C, l.reads.length === 0, `${name}: refusal read the logo`);
  }

  // Paid with logo: one upload of the stored bytes, one create with the asset reference.
  {
    const s = fakeSanity();
    const l = fakeLogo();
    const r = await publish(submission(), s, l);
    ok(C, r.ok === true && r.outcome === 'created' && r.documentId === 'vendorNursery-sub-1', `paid: ${JSON.stringify(r)}`);
    const uploads = s.calls.filter((c) => c.op === 'uploadImage');
    ok(C, uploads.length === 1, `paid: expected 1 upload, got ${uploads.length}`);
    if (uploads[0]) {
      ok(C, Buffer.compare(uploads[0].args[0], LOGO_BYTES) === 0, 'paid: uploaded bytes are not the Storage bytes');
      ok(C, uploads[0].args[1].contentType === 'image/png', 'paid: upload contentType is not the stored type');
      ok(C, /^vendor-[A-Za-z0-9_-]+-logo\.(jpg|png|webp)$/.test(uploads[0].args[1].filename), `paid: filename ${uploads[0].args[1].filename}`);
    }
    ok(C, isDeepStrictEqual(l.reads, ['vendor-marketing/sub-1/logo.png']), `paid: logo reads ${JSON.stringify(l.reads)}`);
    const creates = s.calls.filter((c) => c.op === 'createIfNotExists');
    ok(C, creates.length === 1, `paid: expected 1 create, got ${creates.length}`);
    const expectedDoc = {
      _id: 'vendorNursery-sub-1',
      _type: 'vendorNursery',
      name: 'Alpha Orchids',
      country: 'South Africa',
      website: 'https://alpha.example.invalid',
      bio: 'We grow species orchids for collectors across the Western Cape and beyond.',
      logo: { _type: 'image', asset: { _type: 'reference', _ref: ASSET_ID } },
      listingPaid: true,
    };
    if (creates[0]) ok(C, isDeepStrictEqual(creates[0].args[0], expectedDoc), `paid: created doc ${JSON.stringify(creates[0].args[0])}`);
    ok(C, s.calls.findIndex((c) => c.op === 'uploadImage') < s.calls.findIndex((c) => c.op === 'createIfNotExists'), 'paid: the create must carry the uploaded asset, so upload comes first');
    if (r.ok) {
      const a = r.auditPatch;
      ok(C, a.listingDocumentId === 'vendorNursery-sub-1' && a.listingPaid === true, `paid: audit ${JSON.stringify(a)}`);
      ok(C, a.listingHasLogo === true && a.listingLogoWidthPx === 600 && a.listingLogoHeightPx === 300, `paid: audit logo fields ${JSON.stringify(a)}`);
      ok(C, a.listingHasBio === true, 'paid: listingHasBio');
      ok(C, a.listingPublishedAt instanceof Date && a.listingPublishedAt.getTime() === NOW.getTime(), 'paid: listingPublishedAt is not deps.now');
      ok(C, a.listingSyncedAt instanceof Date && a.listingSyncedAt.getTime() === NOW.getTime(), 'paid: listingSyncedAt is not deps.now');
      ok(C, a.listingPublishedBy === 'admin@example.invalid', 'paid: listingPublishedBy is not the actor');
      ok(C, undefinedPath(a) === null, `paid: audit patch has undefined at ${undefinedPath(a)}`);
      ok(C, isDeepStrictEqual(r.warnings, []), `paid: warnings ${JSON.stringify(r.warnings)}`);
    }
    if (creates[0]) ok(C, undefinedPath(creates[0].args[0]) === null, `paid: doc has undefined at ${undefinedPath(creates[0].args[0])}`);
  }

  // Logo copy failures never block the listing; they leave no logo and a warning.
  for (const [name, logoMode, uploadFails] of [
    ['storage throws', 'throws', false],
    ['storage object missing', 'null', false],
    ['unsupported type', 'svg', false],
    ['sanity upload fails', 'ok', true],
  ] as const) {
    const s = fakeSanity({}, { uploadFails });
    const r = await publish(submission(), s, fakeLogo(logoMode));
    const create = s.calls.find((c) => c.op === 'createIfNotExists');
    ok(C, r.ok === true && r.outcome === 'created', `${name}: listing must still be created, got ${JSON.stringify(r)}`);
    ok(C, create && !('logo' in create.args[0]), `${name}: doc must have no logo key`);
    ok(C, create && create.args[0].listingPaid === true, `${name}: listingPaid`);
    if (r.ok) {
      ok(C, isDeepStrictEqual(r.warnings, ['logo-not-copied']), `${name}: warnings ${JSON.stringify(r.warnings)}`);
      ok(C, r.auditPatch.listingHasLogo === false && r.auditPatch.listingLogoWidthPx === null && r.auditPatch.listingLogoHeightPx === null, `${name}: audit ${JSON.stringify(r.auditPatch)}`);
      ok(C, undefinedPath(r.auditPatch) === null, `${name}: audit undefined at ${undefinedPath(r.auditPatch)}`);
    }
    if (logoMode === 'svg') ok(C, !s.calls.some((c) => c.op === 'uploadImage'), 'unsupported type: must not upload');
  }

  // No logo uploaded and blank bio: nothing read, no bio key, honest audit.
  {
    const s = fakeSanity();
    const l = fakeLogo();
    const r = await publish(submission({ logoPath: null, bio: '   ' }), s, l);
    const create = s.calls.find((c) => c.op === 'createIfNotExists');
    ok(C, l.reads.length === 0 && !s.calls.some((c) => c.op === 'uploadImage'), 'no logo: must not read or upload');
    ok(C, create && !('bio' in create.args[0]) && !('logo' in create.args[0]), 'no logo/bio: doc keys');
    if (r.ok) {
      ok(C, r.auditPatch.listingHasBio === false && r.auditPatch.listingHasLogo === false, `no logo/bio: audit ${JSON.stringify(r.auditPatch)}`);
      ok(C, isDeepStrictEqual(r.warnings, []), 'no logo: no logo-not-copied warning');
    }
  }

  // Consent acknowledged publishes.
  {
    const s = fakeSanity();
    const r = await publish(submission({ marketingPermission: undefined }), s, fakeLogo(), true);
    ok(C, r.ok === true && r.outcome === 'created', 'acknowledged consent must publish');
  }

  // Existing published document: only listingPaid is set, nothing created or uploaded.
  {
    const s = fakeSanity({ 'vendorNursery-sub-1': { _id: 'vendorNursery-sub-1', name: 'Editor name', owner: 'Editor owner' } });
    const l = fakeLogo();
    const r = await publish(submission(), s, l);
    ok(C, r.ok === true && r.outcome === 'already-listed', `existing: ${JSON.stringify(r)}`);
    ok(C, !s.calls.some((c) => c.op === 'createIfNotExists' || c.op === 'uploadImage') && l.reads.length === 0, 'existing: must not create, read or upload');
    const patches = s.calls.filter((c) => c.op === 'patch');
    ok(C, patches.length === 1 && isDeepStrictEqual(patches[0].args, ['vendorNursery-sub-1', { listingPaid: true }, []]), `existing: patches ${JSON.stringify(patches.map((p) => p.args))}`);
    if (r.ok) ok(C, r.auditPatch.listingPaid === true && undefinedPath(r.auditPatch) === null, 'existing: audit');
  }

  // Draft only: the draft gets listingPaid, nothing created.
  {
    const s = fakeSanity({ 'drafts.vendorNursery-sub-1': { _id: 'drafts.vendorNursery-sub-1' } });
    const r = await publish(submission(), s, fakeLogo());
    ok(C, r.ok === true && r.outcome === 'already-listed', 'draft: already-listed');
    const patches = s.calls.filter((c) => c.op === 'patch').map((c) => c.args[0]);
    ok(C, isDeepStrictEqual(patches, ['drafts.vendorNursery-sub-1']), `draft: patched ${JSON.stringify(patches)}`);
    ok(C, !s.calls.some((c) => c.op === 'createIfNotExists'), 'draft: must not create');
  }
}

// ---- refresh ---------------------------------------------------------------------------------

async function refresh(sub: any, sanity: ReturnType<typeof fakeSanity>, logo: ReturnType<typeof fakeLogo>) {
  const m = load('lib/vendor-listing.ts');
  return m.refreshVendorListing({ sanity: sanity.client, readLogo: logo.readLogo, now: NOW }, { submission: sub });
}

async function checkRefresh() {
  const C = 'refresh';
  const m = load('lib/vendor-listing.ts');
  ok(C, typeof m.refreshVendorListing === 'function', 'lib/vendor-listing.ts must export refreshVendorListing');
  if (failures.length) return;
  const listed = { 'vendorNursery-sub-1': { _id: 'vendorNursery-sub-1', name: 'Old', owner: 'Editor owner' } };

  for (const [name, existing, sub, reason] of [
    ['draft open', { ...listed, 'drafts.vendorNursery-sub-1': { _id: 'drafts.vendorNursery-sub-1' } }, submission(), 'draft-open'],
    ['not listed', {}, submission(), 'not-listed'],
    ['beta record', listed, submission({ deployEnv: 'beta' }), 'test-record'],
  ] as const) {
    const s = fakeSanity(existing);
    const r = await refresh(sub, s, fakeLogo());
    ok(C, r.ok === false && r.reason === reason, `${name}: expected ${reason}, got ${JSON.stringify(r)}`);
    ok(C, !s.calls.some((c) => c.op === 'patch' || c.op === 'createIfNotExists' || c.op === 'uploadImage'), `${name}: must write nothing`);
  }

  // Paid, complete: one patch of pipeline-owned fields only.
  {
    const s = fakeSanity(listed);
    const r = await refresh(submission({ countryOfBusinessRegistration: '' }), s, fakeLogo());
    ok(C, r.ok === true && r.outcome === 'refreshed', `paid: ${JSON.stringify(r)}`);
    const patches = s.calls.filter((c) => c.op === 'patch');
    ok(C, patches.length === 1, `paid: expected 1 patch, got ${patches.length}`);
    ok(C, !s.calls.some((c) => c.op === 'createIfNotExists'), 'paid: refresh must not create');
    if (patches[0]) {
      const [id, set, unset] = patches[0].args;
      ok(C, id === 'vendorNursery-sub-1', `paid: patched ${id}`);
      for (const key of [...Object.keys(set), ...unset]) ok(C, PIPELINE.has(key), `paid: refresh touched editor-owned field ${key}`);
      ok(C, set.listingPaid === true && set.name === 'Alpha Orchids', `paid: set ${JSON.stringify(set)}`);
      ok(C, isDeepStrictEqual(set.logo, { _type: 'image', asset: { _type: 'reference', _ref: ASSET_ID } }), 'paid: logo ref');
      ok(C, unset.includes('country') && !unset.includes('logo') && !('country' in set), `paid: blank country must be unset, got set ${JSON.stringify(set)} unset ${JSON.stringify(unset)}`);
      ok(C, undefinedPath(set) === null, `paid: set has undefined at ${undefinedPath(set)}`);
    }
    if (r.ok) {
      ok(C, r.auditPatch.listingPaid === true && r.auditPatch.listingHasLogo === true && r.auditPatch.listingSyncedAt?.getTime() === NOW.getTime(), `paid: audit ${JSON.stringify(r.auditPatch)}`);
      ok(C, !('listingPublishedAt' in r.auditPatch), 'paid: refresh must not rewrite listingPublishedAt');
      ok(C, undefinedPath(r.auditPatch) === null, `paid: audit undefined at ${undefinedPath(r.auditPatch)}`);
    }
  }

  // Unpaid: hidden (listingPaid false), not deleted.
  {
    const s = fakeSanity(listed);
    const r = await refresh(submission({ paymentReceived: false }), s, fakeLogo());
    const patch = s.calls.find((c) => c.op === 'patch');
    ok(C, r.ok === true && patch && patch.args[1].listingPaid === false, `unpaid: listingPaid must be false, got ${JSON.stringify(patch?.args)}`);
    if (r.ok) ok(C, r.auditPatch.listingPaid === false, 'unpaid: audit listingPaid false');
  }

  // Logo copy fails: existing logo kept (not set, not unset), warning.
  {
    const s = fakeSanity(listed);
    const r = await refresh(submission(), s, fakeLogo('throws'));
    const patch = s.calls.find((c) => c.op === 'patch');
    ok(C, patch && !('logo' in patch.args[1]) && !patch.args[2].includes('logo'), `copy fails: logo must be left alone, got ${JSON.stringify(patch?.args)}`);
    if (r.ok) ok(C, isDeepStrictEqual(r.warnings, ['logo-not-copied']), `copy fails: warnings ${JSON.stringify(r.warnings)}`);
  }

  // No logo on the submission: the pipeline logo is removed.
  {
    const s = fakeSanity(listed);
    await refresh(submission({ logoPath: null }), s, fakeLogo());
    const patch = s.calls.find((c) => c.op === 'patch');
    ok(C, patch && patch.args[2].includes('logo'), `no logo: logo must be unset, got ${JSON.stringify(patch?.args)}`);
  }
}

// ---- ownership (PR #365 cross-model finding 1) ------------------------------------------------

const LOGO_AUDIT_KEYS = ['listingHasLogo', 'listingLogoWidthPx', 'listingLogoHeightPx', 'listingLogoSyncedAt'];

async function checkOwnership() {
  const C = 'ownership';
  const m = load('lib/vendor-listing.ts');
  const golden = readJson('logo-path-vectors.json');
  ok(C, typeof m.ownedLogoPath === 'function', 'lib/vendor-listing.ts must export ownedLogoPath (V365-P*)');
  if (typeof m.ownedLogoPath === 'function') {
    for (const v of golden.vectors) {
      const got = m.ownedLogoPath(v.submissionId, v.logoPath);
      const want = v.owned ? v.logoPath : null;
      ok(C, got === want, `${v.vid} ${v.name}: ownedLogoPath(${JSON.stringify(v.submissionId)}, ${JSON.stringify(v.logoPath)}) = ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    }
  }

  // V365-O1: publish never reads, uploads or attaches a logo whose path is not the vendor's own.
  for (const v of golden.vectors.filter((x: { owned: boolean; logoPath: unknown }) => !x.owned && typeof x.logoPath === 'string' && (x.logoPath as string).trim() !== '')) {
    if (!/^[A-Za-z0-9_-]+$/.test(v.submissionId)) continue; // an unsafe id is not a real submission; covered by ownedLogoPath and the reader
    const s = fakeSanity();
    const l = fakeLogo();
    const r = await publish(submission({ id: v.submissionId, logoPath: v.logoPath }), s, l);
    const create = s.calls.find((c) => c.op === 'createIfNotExists');
    ok(C, l.reads.length === 0, `V365-O1 ${v.vid} ${v.name}: publish read Storage path ${JSON.stringify(l.reads)}`);
    ok(C, !s.calls.some((c) => c.op === 'uploadImage'), `V365-O1 ${v.vid}: publish uploaded a logo it does not own`);
    ok(C, r.ok === true && create && !('logo' in create.args[0]), `V365-O1 ${v.vid}: the listing must be created without a logo, got ${JSON.stringify(create?.args[0]?.logo)}`);
    if (r.ok) {
      ok(C, isDeepStrictEqual(r.warnings, ['logo-not-owned']), `V365-O1 ${v.vid}: warnings ${JSON.stringify(r.warnings)}, expected ["logo-not-owned"]`);
      ok(C, r.auditPatch.listingHasLogo === false, `V365-O1 ${v.vid}: audit must record no logo`);
    }
  }

  // The reader is told whose logo it is reading.
  {
    const l = fakeLogo();
    await publish(submission(), fakeSanity(), l);
    ok(C, isDeepStrictEqual(l.calls, [['vendor-marketing/sub-1/logo.png', 'sub-1']]), `readLogo must receive (ownPath, submissionId), got ${JSON.stringify(l.calls)}`);
  }

  // V365-O2: refresh with a foreign path keeps the live logo untouched and its audit as stored.
  {
    const s = fakeSanity({ 'vendorNursery-vendorA': { _id: 'vendorNursery-vendorA', logo: { _type: 'image', asset: { _ref: 'image-old-400x200-png' } } } });
    const l = fakeLogo();
    const r = await load('lib/vendor-listing.ts').refreshVendorListing(
      { sanity: s.client, readLogo: l.readLogo, now: NOW },
      { submission: submission({ id: 'vendorA', logoPath: 'vendor-marketing/vendorB/logo.png' }) },
    );
    const patch = s.calls.find((c) => c.op === 'patch');
    ok(C, l.reads.length === 0 && !s.calls.some((c) => c.op === 'uploadImage'), 'V365-O2: refresh read or uploaded a foreign logo');
    ok(C, patch && !('logo' in patch.args[1]) && !patch.args[2].includes('logo'), `V365-O2: refresh must leave the live logo alone, got ${JSON.stringify(patch?.args)}`);
    if (r.ok) {
      ok(C, isDeepStrictEqual(r.warnings, ['logo-not-owned']), `V365-O2: warnings ${JSON.stringify(r.warnings)}`);
      for (const key of LOGO_AUDIT_KEYS) ok(C, !(key in r.auditPatch), `V365-O2: audit must keep the stored ${key}, but the patch sets it to ${JSON.stringify(r.auditPatch[key])}`);
    }
  }

  // V365-O3: the Storage reader refuses a foreign or malformed path before touching Storage.
  {
    const harness = load('lib/live-beta-split/payments-qa-harness.ts');
    harness.installStubs();
    const opened: string[] = [];
    harness.addStubs({
      'firebase-admin/storage': {
        getStorage: () => ({
          bucket: () => ({
            file: (path: string) => {
              opened.push(path);
              return {
                exists: async () => [true],
                getMetadata: async () => [{ contentType: 'image/png', size: LOGO_BYTES.length }],
                download: async () => [LOGO_BYTES],
              };
            },
          }),
        }),
      },
    });
    const reader = load('lib/vendor-listing-logo-source.ts').readVendorLogoFromStorage;
    for (const v of golden.vectors) {
      opened.length = 0;
      const got = await reader(v.logoPath, v.submissionId);
      if (v.owned) {
        ok(C, got && Buffer.compare(got.data, LOGO_BYTES) === 0 && isDeepStrictEqual(opened, [v.logoPath]), `V365-O3 ${v.vid}: owned path must be read, opened ${JSON.stringify(opened)}`);
      } else {
        ok(C, got === null && opened.length === 0, `V365-O3 ${v.vid} ${v.name}: reader opened ${JSON.stringify(opened)} for submission ${JSON.stringify(v.submissionId)}`);
      }
    }
  }
}

// ---- refresh audit (PR #365 cross-model finding 2) ---------------------------------------------

async function checkRefreshAudit() {
  const C = 'refresh-audit';
  const m = load('lib/vendor-listing.ts');
  const status = load('lib/vendor-listing-status.ts');
  const T0 = new Date('2026-12-02T10:00:00Z');
  const liveDoc = { 'vendorNursery-sub-1': { _id: 'vendorNursery-sub-1', logo: { _type: 'image', asset: { _ref: 'image-old-200x100-png' } } } };
  // What Firestore holds after the earlier publish: a small logo, live.
  const stored = {
    ...submission(), listingDocumentId: 'vendorNursery-sub-1', listingPaid: true, listingHasBio: true,
    listingHasLogo: true, listingLogoWidthPx: 200, listingLogoHeightPx: 100, listingLogoSyncedAt: T0,
    listingSyncedAt: T0, listingPublishedAt: T0, logoUploadedAt: new Date('2026-12-03T10:00:00Z'),
  };
  const refresh = (mode: LogoMode, opts: { uploadFails?: boolean } = {}, over: Record<string, unknown> = {}) => {
    const s = fakeSanity(liveDoc, opts);
    return m.refreshVendorListing({ sanity: s.client, readLogo: fakeLogo(mode).readLogo, now: NOW }, { submission: submission(over) })
      .then((r: any) => ({ r, s })); // result shape is what this check verifies
  };

  // V365-R1..R3: a failed copy keeps the live logo, so the logo audit fields stay as stored.
  for (const [vid, name, mode, uploadFails] of [
    ['V365-R1', 'readLogo throws', 'throws', false],
    ['V365-R2', 'Storage object missing', 'null', false],
    ['V365-R3', 'Sanity upload fails', 'ok', true],
  ] as const) {
    const { r, s } = await refresh(mode, { uploadFails });
    const patch = s.calls.find((c) => c.op === 'patch');
    ok(C, patch && !('logo' in patch.args[1]) && !patch.args[2].includes('logo'), `${vid} ${name}: the live logo must stay, got ${JSON.stringify(patch?.args)}`);
    ok(C, r.ok === true, `${vid}: refresh must still succeed`);
    if (!r.ok) continue;
    for (const key of LOGO_AUDIT_KEYS) {
      ok(C, !(key in r.auditPatch), `${vid} ${name}: audit writes ${key}=${JSON.stringify(r.auditPatch[key])} while the old logo is still live`);
    }
    ok(C, r.auditPatch.listingSyncedAt?.getTime() === NOW.getTime() && r.auditPatch.listingPaid === true, `${vid}: listingSyncedAt/listingPaid must still be written`);
    ok(C, isDeepStrictEqual(r.warnings, ['logo-not-copied']), `${vid}: warnings ${JSON.stringify(r.warnings)}`);
    ok(C, undefinedPath(r.auditPatch) === null, `${vid}: audit undefined at ${undefinedPath(r.auditPatch)}`);
    // The admin view after the write still describes the live logo.
    const after = { ...stored, ...r.auditPatch };
    const codes = status.listingStatusLines(after).map((l: { code: string }) => l.code);
    ok(C, codes.includes('logo-low-resolution'), `${vid}: after the failed refresh the small-logo warning is lost (${JSON.stringify(codes)})`);
    ok(C, !codes.includes('logo-not-copied'), `${vid}: after the failed refresh the admin is told the live logo is missing (${JSON.stringify(codes)})`);
    ok(C, codes.includes('logo-changed'), `${vid}: the newer upload is still pending after the failed refresh (${JSON.stringify(codes)})`);
  }

  // V365-R4: a successful copy records the new logo and its sync time.
  {
    const { r } = await refresh('ok', {}, {});
    if (r.ok) {
      ok(C, r.auditPatch.listingHasLogo === true && r.auditPatch.listingLogoWidthPx === 600 && r.auditPatch.listingLogoHeightPx === 300, `V365-R4: audit ${JSON.stringify(r.auditPatch)}`);
      ok(C, r.auditPatch.listingLogoSyncedAt instanceof Date && r.auditPatch.listingLogoSyncedAt.getTime() === NOW.getTime(), 'V365-R4: listingLogoSyncedAt must be deps.now');
      const codes = status.listingStatusLines({ ...stored, ...r.auditPatch }).map((l: { code: string }) => l.code);
      ok(C, isDeepStrictEqual(codes, ['listed']), `V365-R4: after a good refresh the admin sees ${JSON.stringify(codes)}`);
    } else fail(C, 'V365-R4: refresh failed');
  }

  // V365-R5: the vendor has no logo: the logo is removed and the audit says so.
  {
    const { r, s } = await refresh('ok', {}, { logoPath: null });
    const patch = s.calls.find((c) => c.op === 'patch');
    ok(C, patch && patch.args[2].includes('logo'), 'V365-R5: logo must be unset');
    if (r.ok) {
      ok(C, r.auditPatch.listingHasLogo === false && r.auditPatch.listingLogoWidthPx === null && r.auditPatch.listingLogoHeightPx === null, `V365-R5: audit ${JSON.stringify(r.auditPatch)}`);
      ok(C, r.auditPatch.listingLogoSyncedAt instanceof Date, 'V365-R5: listingLogoSyncedAt must be written when the logo is removed');
    }
  }

  // V365-R6: a new listing records its logo state (copied or none) with its sync time.
  for (const [vid, mode] of [['V365-R6a', 'ok'], ['V365-R6b', 'throws']] as const) {
    const r = await publish(submission(), fakeSanity(), fakeLogo(mode));
    if (r.ok) {
      ok(C, r.auditPatch.listingLogoSyncedAt instanceof Date && r.auditPatch.listingLogoSyncedAt.getTime() === NOW.getTime(), `${vid}: create must write listingLogoSyncedAt`);
      ok(C, r.auditPatch.listingHasLogo === (mode === 'ok'), `${vid}: listingHasLogo must match what the new document has`);
    } else fail(C, `${vid}: publish failed`);
  }
}

// ---- status ----------------------------------------------------------------------------------

function checkStatus() {
  const C = 'status';
  const m = load('lib/vendor-listing-status.ts');
  const golden = readJson('status-vectors.json');
  ok(C, typeof m.listingStatusLines === 'function', 'lib/vendor-listing-status.ts must export listingStatusLines');
  if (failures.length) return;
  ok(C, isDeepStrictEqual(m.LISTING_STATUS_TEXT, golden.texts), 'LISTING_STATUS_TEXT differs from goldens/status-vectors.json texts');
  const warningSet = new Set(golden.warnings);
  for (const v of golden.vectors) {
    const lines = m.listingStatusLines(v.input);
    const codes = lines.map((l: { code: string }) => l.code);
    ok(C, isDeepStrictEqual(codes, v.codes), `${v.name}: codes ${JSON.stringify(codes)} != ${JSON.stringify(v.codes)}`);
    for (const l of lines) {
      ok(C, l.text === golden.texts[l.code], `${v.name}: text for ${l.code}`);
      ok(C, l.warning === warningSet.has(l.code), `${v.name}: warning flag for ${l.code}`);
    }
  }
  // Firestore Timestamp-like and Date inputs read the same as ISO strings.
  const base = golden.vectors.find((v: { name: string }) => v.name === 'logo changed after sync').input;
  const asTs = { ...base, logoUploadedAt: { toMillis: () => Date.parse(base.logoUploadedAt) }, listingLogoSyncedAt: new Date(base.listingLogoSyncedAt) };
  ok(C, m.listingStatusLines(asTs).some((l: { code: string }) => l.code === 'logo-changed'), 'Timestamp/Date inputs must be compared by time');
}

// ---- admin -----------------------------------------------------------------------------------

async function checkAdmin() {
  const C = 'admin';
  const { renderToStaticMarkup } = await import('react-dom/server');
  const React = await import('react');
  const { VendorSubmissionDetail } = load('components/admin/VendorSubmissionDetail.tsx');
  const golden = readJson('status-vectors.json');
  const decode = (html: string) => html.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const base = {
    id: 'sub-1', businessName: 'Alpha Orchids', contactEmail: 'a@example.invalid', vendorCategory: [],
    termsAccepted: true, submittedAt: new Date('2026-11-01T10:00:00Z'),
  };
  // Before publishing: the admin sees what is missing.
  for (const v of golden.vectors) {
    const html = decode(renderToStaticMarkup(
      React.createElement(VendorSubmissionDetail, { submission: { ...base, ...v.input }, standOrderStatus: null, application: null }),
    ));
    for (const code of v.codes) ok(C, html.includes(golden.texts[code]), `${v.name}: detail page does not show "${golden.texts[code]}"`);
  }
}

// ---- query -----------------------------------------------------------------------------------

async function checkQuery() {
  const C = 'query';
  const groq = await import('groq-js');
  const queries = load('sanity/queries.ts');
  const golden = readJson('sanity-fixtures.json');
  for (const [name, expected] of Object.entries(golden.expected) as Array<[string, string[]]>) {
    const query = queries[name];
    ok(C, typeof query === 'string', `sanity/queries.ts must export ${name}`);
    if (typeof query !== 'string') continue;
    const tree = groq.parse(query);
    const value = await groq.evaluate(tree, { dataset: golden.documents });
    const rows = (await value.get()) as Array<{ _id: string }>;
    const ids = rows.map((row) => row._id);
    ok(C, isDeepStrictEqual(ids, expected), `${name}: returned ${JSON.stringify(ids)}, expected ${JSON.stringify(expected)}`);
  }
}

// ---- logo ------------------------------------------------------------------------------------

async function checkLogo() {
  const C = 'logo';
  const { getImageProps } = await import('next/image');
  const loader = load('lib/image-loader.ts').default;
  const helper = load('components/vendors/vendor-logo.ts');
  ok(C, typeof helper.vendorLogoImage === 'function', 'components/vendors/vendor-logo.ts must export vendorLogoImage');
  if (failures.length) return;
  const ref = { _type: 'image', asset: { _type: 'reference', _ref: ASSET_ID } };
  const props = helper.vendorLogoImage(ref, 'Alpha Orchids');
  ok(C, props.alt === 'Alpha Orchids logo', `alt is ${JSON.stringify(props.alt)}`);
  // The box is the card's h-16 (64 CSS px) and the intrinsic ratio: unchanged visual size.
  ok(C, props.width / props.height === 2, `intrinsic ratio ${props.width}x${props.height} changes the 2:1 box`);
  const displayHeight = 64;
  const displayWidth = displayHeight * (props.width / props.height);
  const img = getImageProps({ ...props, loader }).props;
  const candidates = String(img.srcSet ?? '')
    .split(',')
    .map((part: string) => part.trim().split(/\s+/))
    .filter((p: string[]) => p.length === 2)
    .map(([url, descriptor]: string[]) => ({ url: new URL(url), descriptor }));
  ok(C, candidates.length > 0, `no srcset produced: ${JSON.stringify(img)}`);
  const two = candidates.find((c: { descriptor: string }) => c.descriptor === '2x');
  ok(C, two, `no 2x candidate in ${img.srcSet}`);
  if (two) {
    const w = Number(two.url.searchParams.get('w'));
    const h = Number(two.url.searchParams.get('h'));
    ok(C, two.url.hostname === 'cdn.sanity.io', `2x candidate is not a Sanity CDN URL: ${two.url}`);
    ok(C, w >= 2 * displayWidth, `2x candidate w=${w} is under twice the ${displayWidth}px box`);
    ok(C, h >= 2 * displayHeight, `2x candidate h=${h} is under twice the ${displayHeight}px box`);
    ok(C, two.url.searchParams.get('fit') === 'max', `2x candidate must use fit=max (never upscale), got ${two.url.searchParams.get('fit')}`);
  }
  ok(C, !('sizes' in props) || props.sizes === undefined, 'a fixed box uses density descriptors: no sizes');
}

// ---- webhook ---------------------------------------------------------------------------------

async function checkWebhook() {
  const C = 'webhook';
  const harness = load('lib/live-beta-split/payments-qa-harness.ts');
  harness.installStubs();
  const mail: string[] = [];
  harness.addStubs({
    '@/lib/vendor-payment-admin-notice': { sendVendorPaymentAdminNoticeEmail: async () => { mail.push('admin'); } },
    '@/lib/vendor-payment-confirmation': { sendVendorPaymentConfirmationEmail: async () => { mail.push('vendor'); } },
  });
  const { NextRequest } = await import('next/server');
  const ozow = load('lib/ozow.ts');
  const orders = load('lib/vendor-stand-orders.ts');
  const handler = load('lib/vendor-stand-payment-notification.ts');
  const SUB = 'sub-1';
  const ATTEMPT = 'abcdef0123456789';
  const REFERENCE = orders.buildVendorStandOrderReference(SUB, ATTEMPT);
  const LIVE_KEY = harness.FAKE_ENV.OZOW_PRIVATE_KEY;
  const SANDBOX_KEY = harness.FAKE_ENV.OZOW_SANDBOX_PRIVATE_KEY;
  console.error = () => undefined;
  console.warn = () => undefined;
  console.info = () => undefined;

  function seed(live: boolean, sub: Record<string, unknown> = {}) {
    harness.resetState();
    harness.state.store.seed('vendorStandOrders', SUB, {
      id: SUB, vendorSubmissionId: SUB, businessName: 'Acme', contactEmail: 'a@example.invalid', boothSize: 1,
      amount: 1160, expectedGatewayAmount: null, gateway: 'ozow', status: 'pending', attemptId: ATTEMPT,
      gatewayPending: null, gatewayPaymentId: null, issuedInTestMode: !live,
    });
    harness.state.store.seed('vendorSubmissions', SUB, {
      status: 'approved', businessName: 'Acme', contactPersonName: 'Ann', contactEmail: 'a@example.invalid',
      deployEnv: live ? 'live' : 'beta', ...sub,
    });
  }
  function notice(key: string, isTest: string, status = 'Complete') {
    const fields: Record<string, string> = {
      SiteCode: 'ANY-SITE', TransactionId: 'gateway-tx-1', TransactionReference: REFERENCE, Amount: '1160.00',
      Status: status, Optional1: '', Optional2: '', Optional3: '', Optional4: '', Optional5: '',
      CurrencyCode: 'ZAR', IsTest: isTest, StatusMessage: '',
    };
    const params = new URLSearchParams(fields);
    params.set('Hash', ozow.generateOzowHash(fields, ozow.OZOW_NOTIFY_FIELD_ORDER, key));
    return { body: params.toString(), status };
  }
  async function deliver(n: { body: string; status: string }, sync: (id: string) => Promise<void>, timeoutMs?: number) {
    const spy = harness.spyEnv();
    const fakeFetch = async () => Response.json([{ TransactionReference: REFERENCE, Status: n.status, TransactionId: 'gateway-tx-1' }]);
    const host = 'saoc.co.za';
    return handler.POST(
      'ozow',
      new NextRequest(`https://${host}/api/vendors/stand-payment/ozow-itn`, {
        method: 'POST', body: n.body, headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
      }),
      { providerDeps: { env: spy.env, fetch: fakeFetch }, syncListingAfterPayment: sync, ...(timeoutMs ? { listingSyncTimeoutMs: timeoutMs } : {}) },
    );
  }
  const order = () => harness.state.store.get('vendorStandOrders', SUB);
  const sub = () => harness.state.store.get('vendorSubmissions', SUB);

  // Live paid: exactly one sync, after commit.
  {
    seed(true);
    const calls: Array<{ id: string; orderStatus: unknown; paid: unknown }> = [];
    const n = notice(LIVE_KEY, 'false');
    const res = await deliver(n, async (id) => { calls.push({ id, orderStatus: order()?.status, paid: sub()?.paymentReceived }); });
    ok(C, res.status === 200, `live paid: HTTP ${res.status}`);
    ok(C, order()?.status === 'paid', 'live paid: order not settled');
    ok(C, calls.length === 1 && calls[0].id === SUB, `live paid: sync calls ${JSON.stringify(calls)}`);
    ok(C, calls[0]?.orderStatus === 'paid' && calls[0]?.paid === true, `live paid: sync ran before the settlement committed ${JSON.stringify(calls[0])}`);
    // Replay of the same notice: already settled, no second sync.
    await deliver(n, async (id) => { calls.push({ id, orderStatus: order()?.status, paid: sub()?.paymentReceived }); });
    ok(C, calls.length === 1, `replay: sync ran again (${calls.length})`);
  }

  // Paid notice missing the names the emails need: settles, still syncs.
  {
    seed(true, { contactPersonName: undefined });
    const calls: string[] = [];
    await deliver(notice(LIVE_KEY, 'false'), async (id) => { calls.push(id); });
    ok(C, order()?.status === 'paid' && calls.length === 1, `no names: status ${order()?.status}, sync calls ${calls.length}`);
  }

  // Sandbox order: settles, never syncs.
  {
    seed(false);
    const calls: string[] = [];
    await deliver(notice(SANDBOX_KEY, 'true'), async (id) => { calls.push(id); });
    ok(C, order()?.status === 'paid', 'sandbox: order not settled');
    ok(C, calls.length === 0, `sandbox: sync ran (${calls.length})`);
  }

  // Cancelled notice: never syncs.
  {
    seed(true);
    const calls: string[] = [];
    await deliver(notice(LIVE_KEY, 'false', 'Cancelled'), async (id) => { calls.push(id); });
    ok(C, order()?.status !== 'paid' && calls.length === 0, `cancelled: status ${order()?.status}, sync calls ${calls.length}`);
  }

  // A listing failure never fails or rolls back the payment.
  for (const [name, sync] of [
    ['sync throws synchronously', (() => { throw new Error('boom'); }) as unknown as (id: string) => Promise<void>],
    ['sync rejects', async () => { throw new Error('boom'); }],
  ] as const) {
    seed(true);
    mail.length = 0;
    let threw = false;
    let res: Response | null = null;
    try {
      res = await deliver(notice(LIVE_KEY, 'false'), sync);
    } catch {
      threw = true;
    }
    ok(C, !threw && res?.status === 200, `${name}: POST threw or did not acknowledge (${res?.status})`);
    ok(C, order()?.status === 'paid' && sub()?.paymentReceived === true, `${name}: payment rolled back`);
    ok(C, mail.includes('admin') && mail.includes('vendor'), `${name}: payment emails not sent (${JSON.stringify(mail)})`);
  }

  // A hung listing is bounded.
  {
    seed(true);
    const started = Date.now();
    const BOUND_MS = 3000;
    const res = await Promise.race([
      deliver(notice(LIVE_KEY, 'false'), () => new Promise<void>(() => undefined), 50),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), BOUND_MS)),
    ]);
    const elapsed = Date.now() - started;
    ok(C, res !== null && res.status === 200 && elapsed < BOUND_MS, `hung sync: POST did not acknowledge within ${BOUND_MS}ms (got ${res?.status ?? 'nothing'} after ${elapsed}ms)`);
    ok(C, order()?.status === 'paid', 'hung sync: order not settled');
  }
}

// ---- route -----------------------------------------------------------------------------------

async function checkRoute() {
  const C = 'route';
  const harness = load('lib/live-beta-split/payments-qa-harness.ts');
  harness.installStubs();
  let sanity = fakeSanity();
  let logo = fakeLogo();
  class SanityNotConfiguredError extends Error {}
  harness.addStubs({
    '@/lib/admin-auth': {
      getAdminSession: async () => ({ ok: true, decodedToken: { email: 'admin@example.invalid' } }),
      hasCapability: () => true,
    },
    '@/lib/show-window-lookup': { resolveShowWindowLookup: async () => () => null },
    '@/lib/admin-request-guard': { refuseCrossSiteAdminRequest: () => null },
    '@/lib/vendor-listing-sanity': { createListingSanityClient: () => sanity.client, SanityNotConfiguredError },
    '@/lib/vendor-listing-logo-source': { readVendorLogoFromStorage: (p: string) => logo.readLogo(p) },
  });
  console.error = () => undefined;
  console.info = () => undefined;
  const { NextRequest } = await import('next/server');
  const route = load('app/api/admin/vendors/[id]/publish-listing/route.ts');
  const messages = readJson('refusal-messages.json');

  async function post(body: unknown, host = 'saoc.co.za') {
    const res = await route.POST(
      new NextRequest(`https://${host}/api/admin/vendors/sub-1/publish-listing`, {
        method: 'POST', body: JSON.stringify(body), headers: { host, 'content-type': 'application/json' },
      }),
      { params: Promise.resolve({ id: 'sub-1' }) },
    );
    return { status: res.status, body: await res.json() };
  }
  function seed(over: Record<string, unknown> = {}, existing: Record<string, any> = {}) {
    harness.resetState();
    sanity = fakeSanity(existing);
    logo = fakeLogo();
    const { id: _id, ...rest } = submission(over);
    harness.state.store.seed('vendorSubmissions', 'sub-1', rest);
  }
  const writes = () => harness.state.store.writes.filter((w: { collection: string }) => w.collection === 'vendorSubmissions');

  // Unpaid: 409 with the clear message, nothing written anywhere.
  {
    seed({ paymentReceived: false });
    const r = await post({});
    ok(C, r.status === 409 && r.body.reason === 'not-paid', `unpaid: ${r.status} ${JSON.stringify(r.body)}`);
    ok(C, r.body.error === messages['not-paid'], `unpaid: message ${JSON.stringify(r.body.error)}`);
    ok(C, sanity.calls.every((c) => c.op === 'getDocument') && !sanity.calls.some((c) => c.op !== 'getDocument'), 'unpaid: Sanity written');
    ok(C, writes().length === 0, 'unpaid: Firestore written');
  }

  // Beta record on the beta host: test-record refusal.
  {
    seed({ deployEnv: 'beta' });
    const r = await post({}, 'beta.saoc.co.za');
    ok(C, r.status === 409 && r.body.reason === 'test-record' && r.body.error === messages['test-record'], `beta: ${r.status} ${JSON.stringify(r.body)}`);
    ok(C, !sanity.calls.some((c) => c.op !== 'getDocument') && writes().length === 0, 'beta: something written');
  }

  // Paid: created with the logo, audit written without undefined.
  {
    seed();
    const r = await post({});
    ok(C, r.status === 200 && r.body.success === true && r.body.outcome === 'created', `paid: ${r.status} ${JSON.stringify(r.body)}`);
    const create = sanity.calls.find((c) => c.op === 'createIfNotExists');
    ok(C, create && create.args[0].logo?.asset?._ref === ASSET_ID && create.args[0].listingPaid === true, `paid: doc ${JSON.stringify(create?.args[0])}`);
    const w = writes();
    ok(C, w.length === 1, `paid: expected one submission write, got ${w.length}`);
    if (w[0]) {
      const patch = w[0].patch;
      ok(C, patch.listingDocumentId === 'vendorNursery-sub-1' && patch.listingPaid === true && patch.listingHasLogo === true, `paid: audit ${JSON.stringify(patch)}`);
      ok(C, patch.listingPublishedBy === 'admin@example.invalid', 'paid: listingPublishedBy');
      ok(C, undefinedPath(patch) === null, `paid: audit undefined at ${undefinedPath(patch)}`);
    }
  }

  // Refresh mode: one patch, refreshed outcome.
  {
    seed({}, { 'vendorNursery-sub-1': { _id: 'vendorNursery-sub-1', name: 'Old' } });
    const r = await post({ mode: 'refresh' });
    ok(C, r.status === 200 && r.body.outcome === 'refreshed', `refresh: ${r.status} ${JSON.stringify(r.body)}`);
    ok(C, sanity.calls.filter((c) => c.op === 'patch').length === 1 && !sanity.calls.some((c) => c.op === 'createIfNotExists'), 'refresh: expected exactly one patch and no create');
  }

  // Refresh refused while a draft is open.
  {
    seed({}, { 'vendorNursery-sub-1': { _id: 'vendorNursery-sub-1' }, 'drafts.vendorNursery-sub-1': { _id: 'drafts.vendorNursery-sub-1' } });
    const r = await post({ mode: 'refresh' });
    ok(C, r.status === 409 && r.body.reason === 'draft-open' && r.body.error === messages['draft-open'], `draft: ${r.status} ${JSON.stringify(r.body)}`);
  }

  // Unknown mode.
  {
    seed();
    const r = await post({ mode: 'delete' });
    ok(C, r.status === 400, `bad mode: ${r.status}`);
    ok(C, !sanity.calls.some((c) => c.op !== 'getDocument') && writes().length === 0, 'bad mode: something written');
  }
}

// ---- main ------------------------------------------------------------------------------------

const CHECKS: Record<string, () => unknown> = {
  gate: checkGate,
  publish: checkPublish,
  refresh: checkRefresh,
  status: checkStatus,
  ownership: checkOwnership,
  'refresh-audit': checkRefreshAudit,
  admin: checkAdmin,
  query: checkQuery,
  logo: checkLogo,
  webhook: checkWebhook,
  route: checkRoute,
};

const run = CHECKS[which];
if (!run) {
  process.stderr.write(`usage: --check ${Object.keys(CHECKS).join('|')}\n`);
  process.exit(2);
}
function report(): never {
  if (failures.length) {
    process.stdout.write(`FAIL ${which}\n${failures.map((f) => `  - ${f}`).join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(`PASS ${which}\n`);
  process.exit(0);
}
// A rejection nobody awaited (e.g. an un-isolated listing sync) is a finding, not a crash.
process.on('unhandledRejection', (reason) => {
  fail(which, `unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});
// A hang (e.g. an unbounded listing sync) is reported instead of leaving an unsettled await.
const WATCHDOG_MS = 30_000;
setTimeout(() => {
  fail(which, `did not finish within ${WATCHDOG_MS}ms (something awaited a hung promise)`);
  report();
}, WATCHDOG_MS);
try {
  await run();
} catch (error) {
  fail(which, `threw: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
}
report();
