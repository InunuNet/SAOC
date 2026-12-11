import assert from 'node:assert/strict';
import { test } from 'node:test';

import { formatRandForEmail, formatRandWithCentsForEmail } from './vendor-email-money';

test('whole rand gets a comma thousands separator', () => {
  assert.equal(formatRandForEmail(7620), 'R7,620');
  assert.equal(formatRandForEmail(850), 'R850');
  assert.equal(formatRandForEmail(1234567), 'R1,234,567');
});

test('rand with cents gets a comma and two decimals', () => {
  assert.equal(formatRandWithCentsForEmail(7620), 'R7,620.00');
  assert.equal(formatRandWithCentsForEmail(400.5), 'R400.50');
});
