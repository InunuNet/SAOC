import assert from 'node:assert/strict';
import test from 'node:test';

import { VENDOR_REGISTRATION_SESSION_TTL_MS } from './vendor-registration-code-verify-handler.ts';

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

// round2 BUG 1: a vendor on the ~90 field form must not lose the session at minute 31.
test('registration session lasts 4 hours', () => {
  assert.equal(VENDOR_REGISTRATION_SESSION_TTL_MS, FOUR_HOURS_MS);
});
