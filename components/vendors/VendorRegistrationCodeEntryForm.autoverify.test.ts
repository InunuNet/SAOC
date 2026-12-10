import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// The approval-email link verifies the code on load. It must use the one rate-limited verify
// endpoint (no second path), run once, and never log the code.
const source = readFileSync(
  path.join(process.cwd(), 'components/vendors/VendorRegistrationCodeEntryForm.tsx'),
  'utf8',
);

test('the link check goes through the same verify-code endpoint, once', () => {
  assert.equal(source.match(/fetch\(/g)?.length, 1);
  assert.match(source, /\/api\/vendors\/register\/verify-code/);
  assert.match(source, /autoChecked\.current/);
  assert.match(source, /\\d\{4\}/);
});

test('the code is never logged and the wait is announced', () => {
  assert.doesNotMatch(source, /console\./);
  assert.match(source, /Checking your code…/);
});
