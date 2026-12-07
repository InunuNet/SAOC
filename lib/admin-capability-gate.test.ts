import assert from 'node:assert/strict';
import test from 'node:test';

import type { DecodedIdToken } from 'firebase-admin/auth';

process.env['ADMIN_EMAIL_ALLOWLIST'] = 'staff@example.org';

import { adminHasCapability } from './admin-capability-gate';
import type { Capability } from './admin-roles';

// Minimal verified, allowlisted admin token; `roles` is the only thing each case varies.
function token(roles?: unknown): DecodedIdToken {
  return {
    uid: 'staff',
    email: 'staff@example.org',
    email_verified: true,
    admin: true,
    ...(roles === undefined ? {} : { roles }),
  } as unknown as DecodedIdToken; // test fixture: only the claims the gate reads
}

const ROUTE_CAPABILITIES: Record<string, Capability> = {
  'export-csv': 'export-buyer-data',
  'newsletter export-csv': 'export-buyer-data',
  'tickets list': 'search-buyers',
  checkin: 'scan-checkin',
};

for (const [route, capability] of Object.entries(ROUTE_CAPABILITIES)) {
  test(`${route}: an admin with roles undefined is denied`, async () => {
    assert.equal(await adminHasCapability(token(), capability), false);
  });
}

test('door-staff is refused both exports and the tickets list, and allowed check-in', async () => {
  const doorStaff = token({ '*': ['door-staff'] });
  assert.equal(await adminHasCapability(doorStaff, 'export-buyer-data'), false);
  assert.equal(await adminHasCapability(doorStaff, 'search-buyers'), false);
  assert.equal(await adminHasCapability(doorStaff, 'scan-checkin'), true);
});

test('manager is allowed all four routes', async () => {
  const manager = token({ '*': ['manager'] });
  for (const capability of Object.values(ROUTE_CAPABILITIES)) {
    assert.equal(await adminHasCapability(manager, capability), true, capability);
  }
});

test('an empty roles claim (left by a revoke) is denied', async () => {
  assert.equal(await adminHasCapability(token({}), 'export-buyer-data'), false);
});

test('a present but malformed roles claim is denied', async () => {
  for (const roles of [null, 'owner', ['owner']]) {
    assert.equal(await adminHasCapability(token(roles), 'export-buyer-data'), false, String(roles));
    assert.equal(await adminHasCapability(token(roles), 'scan-checkin'), false, String(roles));
  }
});

test('a non-admin token never passes, roles or not', async () => {
  const notAdmin = { ...token({ '*': ['owner'] }), admin: false } as unknown as DecodedIdToken;
  assert.equal(await adminHasCapability(notAdmin, 'scan-checkin'), false);
  const rolelessNotAdmin = { ...token(), admin: false } as unknown as DecodedIdToken;
  assert.equal(await adminHasCapability(rolelessNotAdmin, 'scan-checkin'), false);
});
