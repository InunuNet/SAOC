// F30-A3 - publishVendorListing / refreshVendorListing against an in-memory Sanity double. Amended by
// vendor-listing-finish: the gate is approved AND paid AND a live record, a re-publish PATCHES only
// listingPaid (never an editor-owned field), and refresh re-projects the pipeline-owned fields.
// The double allows getDocument, createIfNotExists, patch and uploadImage and throws on any other
// method. No network, no real client.
// Run from the repo root: pnpm exec tsx contracts/checks/launch-weekend/f30/check-c-publish.mts
import * as listing from '../../../../lib/vendor-listing.ts';
import { fakeSanity, golden, hasUndefinedOwnProp, makeChecker } from './_lib.mts';

const allow = golden<{ sanityDocumentKeys: string[] }>('projection-allowlist.json');
const allowedKeys = [...allow.sanityDocumentKeys, 'logo', 'listingPaid'];
const fx = {
  ...golden<{ submission: Record<string, unknown> }>('pii-fixture.json').submission,
  paymentReceived: true,
  deployEnv: 'live',
  logoPath: 'vendor-marketing/fixtureSubmission01/logo.png',
};
const { eq, ok, finish } = makeChecker('F30-A3 publish');
type Result = { ok: boolean; outcome?: string; reason?: string; documentId?: string; auditPatch?: unknown };
type Deps = { sanity: unknown; readLogo: unknown; now: Date };
const publish = listing.publishVendorListing as
  | ((deps: Deps, input: unknown) => Promise<Result>)
  | undefined;
const refresh = listing.refreshVendorListing as
  | ((deps: Deps, input: unknown) => Promise<Result>)
  | undefined;
ok('publishVendorListing is exported', typeof publish === 'function');
ok('refreshVendorListing is exported', typeof refresh === 'function');

const NOW = new Date('2026-10-20T10:00:00Z');
const readLogo = async () => ({ data: Buffer.from('png-bytes'), contentType: 'image/png' });
const deps = (sanity: unknown): Deps => ({ sanity, readLogo, now: NOW });

if (typeof publish === 'function' && typeof refresh === 'function') {
  const docId = `vendorNursery-${String(fx.id)}`;
  const run = (sanity: unknown, sub: Record<string, unknown>, ack = false) =>
    publish(deps(sanity), { submission: sub, acknowledgeNoConsent: ack, actor: 'admin@example.invalid' });

  // Not listable: zero Sanity traffic of any kind.
  const refused: Array<[string, Record<string, unknown>, string]> = [
    ['submitted', { ...fx, status: 'submitted' }, 'not-approved'],
    ['under-review', { ...fx, status: 'under-review' }, 'not-approved'],
    ['rejected', { ...fx, status: 'rejected' }, 'not-approved'],
    ['approved but unpaid', { ...fx, paymentReceived: false }, 'not-paid'],
    ['approved, payment flag missing', { ...fx, paymentReceived: undefined }, 'not-paid'],
    ['approved, payment flag a string', { ...fx, paymentReceived: 'true' }, 'not-paid'],
    ['beta record', { ...fx, deployEnv: 'beta' }, 'test-record'],
  ];
  for (const [label, sub, reason] of refused) {
    const f = fakeSanity();
    const r = await run(f.sanity, sub);
    eq(`${label}: refused`, [r.ok, r.reason], [false, reason]);
    eq(`${label}: no Sanity calls`, f.calls.length, 0);
  }

  // Approved + paid + consent: created once, allowlisted keys only, logo attached, flag set.
  {
    const f = fakeSanity();
    const r = await run(f.sanity, fx);
    eq('paid: created', [r.ok, r.outcome, r.documentId], [true, 'created', docId]);
    ok('doc id has no dot (a dot makes the document private)', !docId.includes('.'));
    eq('exactly one document write', f.writes().length, 1);
    const doc = f.store.get(docId) ?? {};
    ok('document exists under the deterministic id', Object.keys(doc).length > 0);
    eq('_type', doc._type, 'vendorNursery');
    ok('document keys within allowlist', Object.keys(doc).every((k) => allowedKeys.includes(k)));
    eq('listingPaid set on create', doc.listingPaid, true);
    eq('logo asset reference', doc.logo, { _type: 'image', asset: { _type: 'reference', _ref: 'image-fake-256x128-png' } });
    ok('no SENTINEL in the written document', !JSON.stringify(doc).includes('SENTINEL'));
    ok('no undefined own property in the written document', !hasUndefinedOwnProp(doc));
    ok('no undefined own property in the audit patch', !hasUndefinedOwnProp(r.auditPatch));
  }

  // listing-only counts as consent to list.
  {
    const f = fakeSanity();
    const r = await run(f.sanity, { ...fx, marketingPermission: 'listing-only' });
    eq('listing-only: created', [r.ok, r.outcome], [true, 'created']);
  }

  // Missing consent: refused unless the admin explicitly acknowledges.
  {
    const noConsent = { ...fx, marketingPermission: undefined };
    const f1 = fakeSanity();
    const r1 = await run(f1.sanity, noConsent);
    eq('no consent: refused', [r1.ok, r1.reason], [false, 'consent-missing']);
    eq('no consent: zero writes', f1.writes().length, 0);
    const f2 = fakeSanity();
    const r2 = await run(f2.sanity, noConsent, true);
    eq('no consent + acknowledged: created', [r2.ok, r2.outcome], [true, 'created']);
  }

  // Re-publish rule: a Studio-edited document keeps every editor-owned value; only listingPaid is patched.
  {
    const edited = { _id: docId, _type: 'vendorNursery', name: 'Edited in Studio', bio: 'Edited bio', logo: { _type: 'image' }, extra: 1 };
    const f = fakeSanity({ [docId]: edited });
    const r = await run(f.sanity, fx);
    eq('re-publish: already-listed', [r.ok, r.outcome], [true, 'already-listed']);
    eq('re-publish: only a patch, no create', f.calls.filter((c) => c.startsWith('createIfNotExists')).length, 0);
    eq('re-publish: document equals the edit plus listingPaid', JSON.stringify(f.store.get(docId)), JSON.stringify({ ...edited, listingPaid: true }));
  }

  // An open Studio draft blocks creation; the flag goes on the draft only.
  {
    const draftId = `drafts.${docId}`;
    const f = fakeSanity({ [draftId]: { _id: draftId, _type: 'vendorNursery', name: 'Draft in Studio' } });
    const r = await run(f.sanity, fx);
    eq('draft present: already-listed', [r.ok, r.outcome], [true, 'already-listed']);
    eq('draft present: no create', f.calls.filter((c) => c.startsWith('createIfNotExists')).length, 0);
    eq('draft present: name untouched', f.store.get(draftId)?.name, 'Draft in Studio');
  }

  // Idempotent: a second publish creates nothing and changes no value.
  {
    const f = fakeSanity();
    await run(f.sanity, fx);
    const before = JSON.stringify(f.store.get(docId));
    const r = await run(f.sanity, { ...fx, bio: 'Changed in Firestore afterwards' });
    eq('second publish: already-listed', r.outcome, 'already-listed');
    eq('second publish: document unchanged', JSON.stringify(f.store.get(docId)), before);
    eq('only one create in total', f.calls.filter((c) => c.startsWith('createIfNotExists')).length, 1);
  }

  // Refresh: re-projects pipeline-owned fields, never an editor-owned one; unpaid hides the listing.
  {
    const existing = { _id: docId, _type: 'vendorNursery', name: 'Old', bio: 'Old bio', owner: 'Editor wrote this', listingPaid: true };
    const f = fakeSanity({ [docId]: existing });
    const r = await refresh(deps(f.sanity), { submission: { ...fx, paymentReceived: false } });
    eq('refresh: refreshed', [r.ok, r.outcome], [true, 'refreshed']);
    const doc = f.store.get(docId) ?? {};
    eq('refresh: owner untouched', doc.owner, 'Editor wrote this');
    eq('refresh: unpaid sets listingPaid false', doc.listingPaid, false);
    ok('refresh: name re-projected', String(doc.name).startsWith('PUBLIC-Trading Name'));
    const missing = await refresh(deps(fakeSanity().sanity), { submission: fx });
    eq('refresh: no listing yet', [missing.ok, missing.reason], [false, 'not-listed']);
    const beta = await refresh(deps(fakeSanity({ [docId]: existing }).sanity), { submission: { ...fx, deployEnv: 'beta' } });
    eq('refresh: beta refused', [beta.ok, beta.reason], [false, 'test-record']);
  }
}
finish();
