import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { formRecordVisibleToRequest } from '../admin-record-env';
import { findSubscriberById, type NewsletterTx } from '../newsletter-store';
import {
  undoVendorApplicationDecline,
  type UndoDeclineDb,
} from '../vendor-application-undo-decline';

const ROOT = process.cwd();
const ADMIN_API = path.join(ROOT, 'app', 'api', 'admin');

const LIVE_REQUEST = { headers: { get: () => 'saoc.co.za' } };
const BETA_REQUEST = { headers: { get: () => 'beta.saoc.co.za' } };
const UNKNOWN_REQUEST = { headers: { get: () => 'evil.example.com' } };

function read(...parts: string[]): string {
  return readFileSync(path.join(ROOT, ...parts), 'utf8');
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return entry === 'route.ts' ? [full] : [];
  });
}

// BI1: the one classifier the by-id routes call is the list view's classifier.
test('BI1 a by-id record is visible only in its own environment', () => {
  assert.equal(formRecordVisibleToRequest(LIVE_REQUEST, { deployEnv: 'live' }), true);
  assert.equal(formRecordVisibleToRequest(LIVE_REQUEST, {}), false, 'no stamp is legacy beta data');
  assert.equal(formRecordVisibleToRequest(LIVE_REQUEST, { deployEnv: 'beta' }), false);
  assert.equal(formRecordVisibleToRequest(BETA_REQUEST, { deployEnv: 'beta' }), true);
  assert.equal(formRecordVisibleToRequest(BETA_REQUEST, { deployEnv: 'live' }), false);
  assert.equal(formRecordVisibleToRequest(BETA_REQUEST, {}), true);
});

test('BI2 an unknown environment or an unreadable record is visible nowhere', () => {
  for (const record of [{ deployEnv: 'live' }, { deployEnv: 'beta' }, {}, undefined]) {
    assert.equal(formRecordVisibleToRequest(UNKNOWN_REQUEST, record), false);
  }
  // One rule: only an exact live stamp is live; any other value belongs to beta and local.
  assert.equal(formRecordVisibleToRequest(LIVE_REQUEST, { deployEnv: 'staging' }), false);
  assert.equal(formRecordVisibleToRequest(BETA_REQUEST, { deployEnv: 'staging' }), true);
});

// BI3: every admin route under a dynamic [id] segment guards on the same classifier, and the
// guard comes before the first write or mail in the file.
const WRITE_MARKERS = [
  'await ref.update(',
  'await commitReviewTransition(',
  'runTransaction(',
  'await deliverConfirmationEmailAfterCommit(',
  'await publishVendorListing(',
  'await sendVendor',
];

test('BI3 every admin [id] route guards by environment before any write or mail', () => {
  const idRoutes = routeFiles(ADMIN_API).filter((file) => file.includes(`${path.sep}[id]${path.sep}`));
  assert.ok(idRoutes.length >= 8, `found ${idRoutes.length} by-id routes`);
  for (const file of idRoutes) {
    const source = readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    const undoDecline = file.includes('undo-decline');
    const guard = undoDecline ? 'isVisible:' : 'formRecordVisibleToRequest(request';
    const guardAt = source.indexOf(guard);
    assert.ok(guardAt >= 0, `${rel} has no environment guard`);
    if (undoDecline) continue; // the guard runs inside the helper, tested in BI4
    for (const marker of WRITE_MARKERS) {
      const markerAt = source.indexOf(marker);
      if (markerAt >= 0) {
        assert.ok(guardAt < markerAt, `${rel}: guard must come before ${marker}`);
      }
    }
  }
});

test('BI3 the guarded routes answer their existing not-found response', () => {
  const expected: Array<[string, string]> = [
    ['vendors/[id]/review', 'Vendor submission not found.'],
    ['vendors/[id]/payment', 'Vendor submission not found.'],
    ['vendors/[id]/resend-payment-link', 'Vendor submission not found.'],
    ['vendors/[id]/publish-listing', 'Vendor submission not found.'],
    ['vendors/applications/[id]/review', 'Vendor application not found.'],
    ['vendors/applications/[id]/reissue-code', 'Vendor application not found.'],
  ];
  for (const [route, message] of expected) {
    const source = read('app', 'api', 'admin', ...route.split('/'), 'route.ts');
    const guarded = /if \(!\w+\.exists \|\| !formRecordVisibleToRequest\(request, [\w.]+\(\)\)\) \{\s*return NextResponse\.json\(\{ error: '([^']+)' \}, \{ status: 404 \}\)/;
    const match = guarded.exec(source);
    assert.ok(match, `${route}: guard and 404 are one branch`);
    assert.equal(match[1], message);
  }
});

// BI4: undo-decline (the guard is inside the helper's transaction).
function undoDb(record: Record<string, unknown> | undefined) {
  const writes: string[] = [];
  const db: UndoDeclineDb = {
    collection: () => ({ doc: () => ({}) }),
    runTransaction: (fn) =>
      fn({
        get: async () => ({ exists: record !== undefined, data: () => record }),
        update: () => writes.push('update'),
        set: () => writes.push('set'),
      }),
  };
  return { db, writes };
}

function undoDeps(record: Record<string, unknown> | undefined, request: typeof LIVE_REQUEST) {
  const { db, writes } = undoDb(record);
  return {
    writes,
    deps: {
      authorise: async () => ({ ok: true as const, uid: 'u', email: 'a@b.test' }),
      db,
      applicationsCollection: 'vendorApplications',
      isVisible: (data: Record<string, unknown> | undefined) => formRecordVisibleToRequest(request, data),
    },
  };
}

test('BI4 undo-decline of another environment is not found and writes nothing', async () => {
  const hidden = undoDeps({ status: 'declined', deployEnv: 'live' }, BETA_REQUEST);
  const outcome = await undoVendorApplicationDecline('app1', hidden.deps);
  assert.equal(outcome.status, 404);
  assert.deepEqual(outcome.body, { error: 'Vendor application not found.' });
  assert.deepEqual(hidden.writes, []);
});

test('BI4 undo-decline of the same environment still works', async () => {
  const own = undoDeps({ status: 'declined', deployEnv: 'beta' }, BETA_REQUEST);
  const outcome = await undoVendorApplicationDecline('app1', own.deps);
  assert.equal(outcome.status, 200);
  assert.deepEqual(own.writes, ['update', 'set']);
  const legacy = undoDeps({ status: 'declined' }, BETA_REQUEST);
  assert.equal((await undoVendorApplicationDecline('app1', legacy.deps)).status, 200);
});

// BI5: the admin newsletter unsubscribe finds only subscribers of its own environment.
function newsletterTx(doc: Record<string, unknown> | null, id = 'abc'): NewsletterTx {
  return {
    // The id is seeded into the cache, so the transaction itself is never called; the cast is
    // the only way to build a test double for Firestore's Transaction class.
    tx: {} as NewsletterTx['tx'],
    docs: new Map(doc === null ? [] : [[id, doc]]),
  };
}

test('BI5 admin newsletter lookup hides a subscriber of the other environment', async () => {
  // Id form and stamp must agree: live = 'live-' + hash stamped live; beta = bare hash, not stamped live.
  const live = { email: 'a@b.test', status: 'subscribed', topics: ['events'], deployEnv: 'live' };
  assert.equal(await findSubscriberById('live-abc', newsletterTx(live, 'live-abc'), 'beta'), null);
  assert.equal(await findSubscriberById('live-abc', newsletterTx(live, 'live-abc'), 'unknown'), null);
  const found = await findSubscriberById('live-abc', newsletterTx(live, 'live-abc'), 'live');
  assert.equal(found?.status, 'subscribed');
  // A bare id stamped live is misfiled: neither environment finds it.
  assert.equal(await findSubscriberById('abc', newsletterTx(live), 'live'), null);
  assert.equal(await findSubscriberById('abc', newsletterTx(live), 'beta'), null);
  const unstamped = { email: 'a@b.test', status: 'subscribed', topics: ['events'] };
  assert.equal(await findSubscriberById('live-abc', newsletterTx(unstamped, 'live-abc'), 'live'), null);
  assert.equal(await findSubscriberById('abc', newsletterTx(unstamped), 'live'), null);
  assert.ok(await findSubscriberById('abc', newsletterTx(unstamped), 'beta'));
});

// The newsletter subscribe route's two-way rule is tested end to end in newsletter-env-ids.test.ts.

// BI7: public routes that take an id or a code from the client and then read or write by it.
test('BI7 public id and code lookups are scoped to the request environment', () => {
  const verify = read('app', 'api', 'vendors', 'register', 'verify-code', 'route.ts');
  assert.match(verify, /formRecordVisibleIn\(env, doc\.data\(\)\.deployEnv\)/);
  const register = read('app', 'api', 'vendors', 'register', 'route.ts');
  assert.ok(
    register.indexOf('formRecordVisibleIn(formEnv.env') < register.indexOf('claimRegistrationToken(db'),
  );
  // The post-submit [id] upload routes are retired (round 1 F8); the staging route scopes the
  // application it resolves from the session cookie to the request environment.
  const staging = read('app', 'api', 'vendors', 'register', 'marketing-asset', 'route.ts');
  assert.match(staging, /formRecordVisibleIn\(formEnv\.env, application\?\.\['deployEnv'\]\)/);
  const initiate = read('app', 'api', 'vendors', 'stand-payment', 'initiate', 'route.ts');
  // The route decides from the SAME `env` its payment mode came from (requestHostContext), so a
  // submission of the other environment gets the generic refusal. Behaviour is pinned in
  // payments-qa-stand.test.ts (live-host rows and the unstamped-403 row).
  assert.match(initiate, /formRecordVisibleIn\(env, submissionData\.deployEnv\)/);
});
