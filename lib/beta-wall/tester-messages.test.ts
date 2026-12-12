import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  federatedSignInErrorMessage,
  passwordSignInErrorMessage,
  requestPasswordReset,
} from '../admin-login-errors';
import {
  TESTER_RESET_SENT,
  TESTER_UNAVAILABLE,
  testerMessage,
  testerResetMessage,
} from './tester-messages';

const FORBIDDEN = /firebase|admin account|allowlist|session|\b401\b/i;
const CODES = [
  'auth/popup-closed-by-user',
  'auth/popup-blocked',
  'auth/admin-restricted-operation',
  'auth/unauthorized-domain',
  'auth/account-exists-with-different-credential',
  'auth/operation-not-allowed',
  'auth/network-request-failed',
  'auth/cancelled-popup-request',
  'auth/invalid-credential',
  'auth/too-many-requests',
  'auth/something-new',
];

test('no sign-in error a tester can see carries admin or technical wording', () => {
  for (const code of CODES) {
    const err = { code };
    for (const raw of [federatedSignInErrorMessage(err), passwordSignInErrorMessage(err)]) {
      const shown = testerMessage(raw);
      assert.doesNotMatch(shown, FORBIDDEN, `${code}: ${shown}`);
    }
  }
});

test('admin-only wording becomes the plain tester message', () => {
  for (const code of ['auth/unauthorized-domain', 'auth/admin-restricted-operation']) {
    assert.equal(testerMessage(federatedSignInErrorMessage({ code })), TESTER_UNAVAILABLE);
  }
});

test('plain messages and empty text pass through unchanged', () => {
  assert.equal(testerMessage(''), '');
  assert.equal(testerMessage('Email or password not recognised.'), 'Email or password not recognised.');
});

test('the password reset confirmation never mentions an admin account', async () => {
  const sent = await requestPasswordReset('a@example.com', async () => undefined);
  assert.equal(testerResetMessage(sent.status, sent.message), TESTER_RESET_SENT);
  const prompt = await requestPasswordReset('  ', async () => undefined);
  assert.doesNotMatch(testerResetMessage(prompt.status, prompt.message), FORBIDDEN);
});
