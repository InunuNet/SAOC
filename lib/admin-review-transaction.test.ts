import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { DocumentReference, Firestore } from 'firebase-admin/firestore';

import { commitReviewTransition } from './admin-review-transaction';
import { decideVendorApplicationTransition } from './vendor-application-review';

type Doc = { status: string } & Record<string, unknown>;

/** In-memory db whose transactions run one at a time, like Firestore's retry-on-contention. */
function fakeDb(doc: Doc | null): { db: Firestore; ref: DocumentReference; current: () => Doc | null } {
  let stored = doc;
  const fake = {
    async runTransaction<T>(work: (transaction: unknown) => Promise<T>): Promise<T> {
      return work({
        async get() {
          return { exists: stored !== null, data: () => (stored ? { ...stored } : undefined) };
        },
        update(_ref: unknown, patch: object) {
          stored = { ...(stored as Doc), ...patch };
        },
      });
    },
  };
  // Cast: the fake implements only the two members commitReviewTransition calls.
  return { db: fake as unknown as Firestore, ref: {} as DocumentReference, current: () => stored };
}

const approve = (data: Record<string, unknown>) =>
  decideVendorApplicationTransition({
    currentStatus: data.status as 'pending',
    action: 'approve',
    reviewerEmail: 'a@saoc.test',
    now: new Date('2027-01-01T00:00:00Z'),
  });

test('the second of two approvals is refused and writes nothing', async () => {
  const { db, ref, current } = fakeDb({ status: 'pending' });
  const first = await commitReviewTransition(db, ref, approve);
  const second = await commitReviewTransition(db, ref, approve);
  assert.equal(first.kind, 'committed');
  assert.equal(second.kind, 'refused');
  assert.equal(current()?.status, 'approved');
});

test('a missing document is reported, not written', async () => {
  const { db, ref } = fakeDb(null);
  const outcome = await commitReviewTransition(db, ref, approve);
  assert.equal(outcome.kind, 'not-found');
});

test('both review routes commit through the transaction helper', () => {
  const routes = [
    'app/api/admin/vendors/applications/[id]/review/route.ts',
    'app/api/admin/vendors/[id]/review/route.ts',
  ];
  for (const route of routes) {
    const source = readFileSync(path.join(process.cwd(), route), 'utf8');
    assert.ok(source.includes('commitReviewTransition('), `${route} must use the helper`);
    // The review decision itself must only be written inside the helper. The one direct update
    // allowed is the stand-payment link record written before its email (SEC-22, #379 a30be4556).
    const directUpdates = source.match(/await ref\.update\(\{\s*(\w+)/g) ?? [];
    const unexpected = directUpdates.filter((call) => !/standPaymentLink$/.test(call));
    assert.deepEqual(unexpected, [], `${route} must not write the decision outside the helper`);
    assert.equal(
      (source.match(/await ref\.update\(/g) ?? []).length,
      directUpdates.length,
      `${route} has an update call the check could not classify`,
    );
  }
});
