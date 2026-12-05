import assert from 'node:assert/strict';
import test from 'node:test';

import { signedOutLoginUrl } from './admin-page-guard';

test('an expired session on the scan-checkin guard returns to the door after sign-in', async () => {
  assert.equal(
    await signedOutLoginUrl(async () => '/admin/door'),
    '/admin/login?next=%2Fadmin%2Fdoor',
  );
});

test('an absent or spoofed path header falls back to bare login', async () => {
  for (const value of [null, '', '//evil.example/admin/door', 'https://evil.example/admin', '/admin\\x', '/elsewhere']) {
    assert.equal(await signedOutLoginUrl(async () => value), '/admin/login', String(value));
  }
});
