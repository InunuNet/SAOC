import assert from 'node:assert/strict';
import test from 'node:test';

import type { Firestore } from 'firebase-admin/firestore';

import type { VendorSubmission } from '../types/index.ts';
import {
  findApplicationForSubmission,
  withVendorApplicationId,
} from './vendor-submission-application.ts';

interface FakeDoc {
  id: string;
  data: Record<string, unknown>;
}

// Minimal structural stand-in for the two Firestore calls the lookup makes.
function fakeDb(docs: FakeDoc[]): Firestore {
  const collection = {
    doc: (id: string) => ({
      get: async () => {
        const found = docs.find((d) => d.id === id);
        return { exists: found !== undefined, id, data: () => found?.data };
      },
    }),
    where: (_field: string, _op: string, value: unknown) => ({
      get: async () => ({
        docs: docs
          .filter((d) => d.data.contactEmail === value)
          .map((d) => ({ id: d.id, data: () => d.data })),
      }),
    }),
  };
  return { collection: () => collection } as unknown as Firestore; // test double
}

function submission(overrides: Partial<VendorSubmission>): VendorSubmission {
  return {
    id: 's1',
    businessName: 'Changed Name',
    contactEmail: 'changed@example.test',
    ...overrides,
  } as VendorSubmission; // test double: only the fields the lookup reads
}

// round2 BUG 9: the write stamps the verified application id on the submission.
test('withVendorApplicationId adds the verified application id and keeps the fields', () => {
  const stamped = withVendorApplicationId({ businessName: 'A' }, 'app-1');
  assert.deepEqual(stamped, { businessName: 'A', applicationId: 'app-1' });
});

// round2 BUG 9: a registration whose name and email differ from the application still links.
test('stored applicationId links the application even when name and email changed', async () => {
  const db = fakeDb([
    { id: 'app-1', data: { businessName: 'Original Name', contactEmail: 'orig@example.test' } },
  ]);
  const found = await findApplicationForSubmission(db, submission({ applicationId: 'app-1' }));
  assert.equal(found?.id, 'app-1');
});

test('without applicationId the email and name match still works', async () => {
  const db = fakeDb([
    { id: 'app-2', data: { businessName: 'Same Name', contactEmail: 'same@example.test' } },
  ]);
  const found = await findApplicationForSubmission(
    db,
    submission({ businessName: ' same name ', contactEmail: 'same@example.test' }),
  );
  assert.equal(found?.id, 'app-2');
});

test('a stored applicationId whose document is gone falls back to the match', async () => {
  const db = fakeDb([
    { id: 'app-3', data: { businessName: 'Same Name', contactEmail: 'same@example.test' } },
  ]);
  const found = await findApplicationForSubmission(
    db,
    submission({
      applicationId: 'missing',
      businessName: 'Same Name',
      contactEmail: 'same@example.test',
    }),
  );
  assert.equal(found?.id, 'app-3');
});
