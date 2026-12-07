import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import type { DocumentReference, Firestore } from 'firebase-admin/firestore';

import { commitReviewTransition } from './admin-review-transaction';
import {
  decideReissue,
  isRegistrationConsumed,
  REISSUE_REGISTERED_ERROR,
} from './vendor-code-reissue';

test('an application with a consumed registration token is registered', () => {
  assert.equal(isRegistrationConsumed({ registrationTokenConsumedAt: new Date() }), true);
});

test('an application with a consumed registration code is registered', () => {
  assert.equal(isRegistrationConsumed({ registrationCodeConsumedAt: new Date() }), true);
});

test('an application with neither consumed timestamp is not registered', () => {
  assert.equal(isRegistrationConsumed({}), false);
  assert.equal(
    isRegistrationConsumed({ registrationTokenConsumedAt: null, registrationCodeConsumedAt: null }),
    false,
  );
});

test('reissue-code refuses a registered vendor before it touches the secret or writes', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'app/api/admin/vendors/applications/[id]/reissue-code/route.ts'),
    'utf8',
  );
  const refuseAt = source.indexOf('isRegistrationConsumed(data)');
  assert.ok(refuseAt > 0, 'route must call isRegistrationConsumed');
  assert.ok(refuseAt < source.indexOf("getSecret('VENDOR_REGISTRATION_TOKEN_SECRET')"));
  assert.ok(refuseAt < source.indexOf('commitReviewTransition('));
});

test('reissue-code writes only inside the transaction and emails only after it commits', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'app/api/admin/vendors/applications/[id]/reissue-code/route.ts'),
    'utf8',
  );
  assert.ok(!source.includes('await ref.update('), 'no write outside the transaction');
  const commitAt = source.indexOf('commitReviewTransition(');
  assert.ok(commitAt > 0);
  assert.ok(commitAt < source.indexOf('deliverConfirmationEmailAfterCommit('));
  assert.ok(source.includes("committed.kind === 'refused'"));
});

test('a claim landing between read and write ends in a refusal with nothing written', async () => {
  type Doc = Record<string, unknown>;
  let stored: Doc = { status: 'approved' };
  const written: object[] = [];
  const fake = {
    async runTransaction<T>(work: (transaction: unknown) => Promise<T>): Promise<T> {
      // Attempt 1 reads the stale document; the vendor's claim then commits, which makes
      // Firestore discard attempt 1 and retry. Attempt 2 must read the claimed document.
      const attempts = [() => stored, () => stored];
      let attempt = 0;
      for (;;) {
        const read = attempts[attempt]!;
        const pending: object[] = [];
        const result = await work({
          async get() {
            return { exists: true, data: () => ({ ...read() }) };
          },
          update(_ref: unknown, patch: object) {
            pending.push(patch);
          },
        });
        if (attempt === 0) {
          stored = { ...stored, registrationTokenConsumedAt: new Date() };
          attempt = 1;
          continue;
        }
        written.push(...pending);
        return result;
      }
    },
  };
  // Cast: the fake implements only the members commitReviewTransition calls.
  const outcome = await commitReviewTransition(
    fake as unknown as Firestore,
    {} as DocumentReference,
    (data) => decideReissue(data, { registrationCodeId: '4821' }),
  );
  assert.deepEqual(outcome, { kind: 'refused', error: REISSUE_REGISTERED_ERROR });
  assert.deepEqual(written, []);
});

test('the drawer swaps the Reissue code button for the registered sentence when consumed', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'components/admin/VendorApplicationReviewTable.tsx'),
    'utf8',
  );
  assert.ok(source.includes('isRegistrationConsumed(selected) ? ('));
  assert.ok(source.includes('<p className="text-[13px] text-muted">{REISSUE_REGISTERED_ERROR}</p>'));
  assert.ok(source.includes('!isRegistrationConsumed(selected) ? ('));
});
