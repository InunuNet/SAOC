import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { isHalfSpecifiedScope } from './admin-revoke-plan';

test('exactly one of role and show is a half-specified scope', () => {
  assert.equal(isHalfSpecifiedScope('door-staff', undefined), true);
  assert.equal(isHalfSpecifiedScope(undefined, 'nationalShow'), true);
});

test('a scope flag with no value is half-specified', () => {
  assert.equal(isHalfSpecifiedScope('', undefined), true);
  assert.equal(isHalfSpecifiedScope('door-staff', ''), true);
});

test('neither flag (full revoke) and both flags (scoped revoke) are accepted', () => {
  assert.equal(isHalfSpecifiedScope(undefined, undefined), false);
  assert.equal(isHalfSpecifiedScope('door-staff', 'nationalShow'), false);
});

test('admin-revoke.ts checks the scope before any Firebase call', () => {
  const source = readFileSync(path.join(process.cwd(), 'scripts/admin-revoke.ts'), 'utf8');
  const guardAt = source.indexOf('isHalfSpecifiedScope(role, show)');
  assert.ok(guardAt > 0, 'the script must call isHalfSpecifiedScope');
  assert.ok(guardAt < source.indexOf('getAuth(initAdminApp())'), 'guard must precede getAuth');
});
