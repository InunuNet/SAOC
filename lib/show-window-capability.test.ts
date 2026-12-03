import assert from 'node:assert/strict';
import test from 'node:test';

import type { DecodedIdToken } from 'firebase-admin/auth';

process.env['ADMIN_EMAIL_ALLOWLIST'] = 'staff@example.org';

import { hasCapability } from './admin-auth';
import { ShowWindowCache, resolveShowWindowLookup } from './show-window-lookup';

const SHOW_ID = 'show-1';
const NOW = new Date('2027-09-24T10:00:00Z');

const DOOR_STAFF = {
  uid: 'staff',
  email: 'staff@example.org',
  email_verified: true,
  admin: true,
  roles: { [SHOW_ID]: ['door-staff'] },
} as unknown as DecodedIdToken; // test fixture: only the claims the gate reads

test('cold start with a throwing window read: hasCapability is false and nothing throws', async () => {
  const cache = new ShowWindowCache(async () => {
    throw new Error('sanity down');
  });
  const original = console.error;
  console.error = () => undefined;
  try {
    const lookupShowWindow = await resolveShowWindowLookup(SHOW_ID, NOW, { cache });
    assert.equal(
      hasCapability(DOOR_STAFF, SHOW_ID, 'scan-checkin', { now: NOW, lookupShowWindow }),
      false
    );
  } finally {
    console.error = original;
  }
});

test('with a good window the same door-staff account has the capability', async () => {
  const cache = new ShowWindowCache(async () => ({
    startDate: new Date('2027-09-23T00:00:00+02:00'),
    endDate: new Date('2027-09-26T23:59:59+02:00'),
  }));
  const lookupShowWindow = await resolveShowWindowLookup(SHOW_ID, NOW, { cache });
  assert.equal(
    hasCapability(DOOR_STAFF, SHOW_ID, 'scan-checkin', { now: NOW, lookupShowWindow }),
    true
  );
});
