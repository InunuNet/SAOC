import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { isCodeLockInForce } from './vendor-code-lock-display';

const NOW = new Date('2027-01-01T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60 * 1000);

test('a lock stamped five minutes ago is still in force', () => {
  assert.equal(isCodeLockInForce(minutesAgo(5), NOW), true);
});

test('a lock stamped twenty minutes ago has expired', () => {
  assert.equal(isCodeLockInForce(minutesAgo(20), NOW), false);
});

test('no lock stamp is not locked, and an ISO string stamp is understood', () => {
  assert.equal(isCodeLockInForce(null, NOW), false);
  assert.equal(isCodeLockInForce(undefined, NOW), false);
  assert.equal(isCodeLockInForce(minutesAgo(1).toISOString(), NOW), true);
});

test('the drawer pill uses the lock-in-force check, not the bare timestamp', () => {
  const source = readFileSync(
    path.join(process.cwd(), 'components/admin/VendorApplicationReviewTable.tsx'),
    'utf8',
  );
  assert.ok(source.includes('isCodeLockInForce(selected.registrationCodeLockedAt'));
  assert.ok(!source.includes('{selected.registrationCodeLockedAt ? ('));
});
