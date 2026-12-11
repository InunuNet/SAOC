import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveAuthDomain } from './firebase-auth-domain';

const FALLBACK = 'saoc-webapp.firebaseapp.com';

test('each host we serve signs in from its own origin', () => {
  for (const host of ['saoc.co.za', 'beta.saoc.co.za', 'nos.saoc.co.za', 'beta.nos.saoc.co.za']) {
    assert.equal(resolveAuthDomain(host, FALLBACK), host);
  }
});

test('hostnames are matched case-insensitively and returned lower-case', () => {
  assert.equal(resolveAuthDomain('NOS.SAOC.CO.ZA', FALLBACK), 'nos.saoc.co.za');
});

test('local, dev, www, platform, look-alike and missing hosts use the Firebase domain', () => {
  for (const host of [
    'localhost',
    'nos.localhost',
    'dev.saoc.co.za',
    'www.saoc.co.za',
    'saoc-webapp.hosted.app',
    'saoc.co.za.evil.example',
    'evilsaoc.co.za',
    'saoc.co.za:3000',
    '',
    null,
    undefined,
  ]) {
    assert.equal(resolveAuthDomain(host, FALLBACK), FALLBACK, String(host));
  }
});
