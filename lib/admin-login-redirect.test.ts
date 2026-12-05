import assert from 'node:assert/strict';
import { test } from 'node:test';

import { adminLoginUrlFor } from './admin-login-redirect';

test('a signed-out door request keeps its destination', () => {
  assert.equal(adminLoginUrlFor('/admin/door'), '/admin/login?next=%2Fadmin%2Fdoor');
});

test('missing, off-site and look-alike paths fall back to bare login', () => {
  for (const bad of [null, undefined, '', 'admin/door', '//evil.example/admin', '/\\evil', '/administrator', '/other']) {
    assert.equal(adminLoginUrlFor(bad), '/admin/login', String(bad));
  }
});

test('the login page itself is never carried as next', () => {
  assert.equal(adminLoginUrlFor('/admin/login'), '/admin/login');
});
