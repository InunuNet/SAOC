import assert from 'node:assert/strict';
import { test } from 'node:test';

import { emailsDiffer, maskEmail } from './vendor-email-mismatch.ts';

test('same address, any case or spacing, is not a mismatch', () => {
  assert.equal(emailsDiffer('Jane@Gmail.com', '  jane@gmail.com '), false);
});

test('a different address is a mismatch', () => {
  assert.equal(emailsDiffer('jane@gmail.com', 'jane2@gmail.com'), true);
});

test('a missing or blank side is not a mismatch', () => {
  assert.equal(emailsDiffer(undefined, 'a@b.co'), false);
  assert.equal(emailsDiffer('a@b.co', ''), false);
  assert.equal(emailsDiffer(null, null), false);
});

test('masking keeps the first character and the domain', () => {
  assert.equal(maskEmail('jane@gmail.com'), 'j***@gmail.com');
  assert.equal(maskEmail(' Zoë@example.co.za '), 'Z***@example.co.za');
  assert.equal(maskEmail('😀x@example.com'), '😀***@example.com');
});

test('a value without a usable @ is fully masked', () => {
  assert.equal(maskEmail('nonsense'), '***');
  assert.equal(maskEmail('@x.com'), '***');
  assert.equal(maskEmail('a@'), '***');
});

test('a stored address with trailing full stops equals the typed one (no false notice)', () => {
  assert.equal(emailsDiffer('jane@gmail.com.', 'jane@gmail.com'), false);
  assert.equal(emailsDiffer('jane@gmail.com', ' Jane@Gmail.com.. '), false);
  assert.equal(emailsDiffer('jane@gmail.com.', 'jane2@gmail.com'), true);
});
