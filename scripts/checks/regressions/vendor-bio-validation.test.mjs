// Regression test: the vendor bio rules are one shared module (lib/vendor-bio.ts) used by the
// form and the server. Team lead, 30 Nov 2026: the textarea allowed 2000 characters but
// the server capped at 1000, so a valid 20-100 word bio could be rejected. Same cap, same word
// counting function, same error text. No network or Firestore.
//   npx tsx --test scripts/checks/regressions/vendor-bio-validation.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BIO_MAX_CHARACTERS,
  BIO_MAX_WORDS,
  BIO_MIN_WORDS,
  BIO_WORD_COUNT_ERROR,
  countBioWords,
} from '../../../lib/vendor-bio.ts';
import './ts-extensionless-resolver.mjs';

const { validateVendorSubmissionInput } = await import('../../../lib/vendor-submissions.ts');

const bioErrors = (bio) =>
  validateVendorSubmissionInput({ bio }).errors.filter((e) => e.startsWith('bio'));

// Words of 6 letters plus a space: 100 words is 699 characters, inside the 1000 cap.
const words = (n) => Array.from({ length: n }, () => 'orchid').join(' ');

test('the character cap is 1000, the same number the textarea uses', () => {
  assert.equal(BIO_MAX_CHARACTERS, 1000);
});

test('a real 100-word bio is accepted by the server', () => {
  const bio = words(BIO_MAX_WORDS);
  assert.ok(bio.length > 500 && bio.length <= BIO_MAX_CHARACTERS, `length ${bio.length}`);
  assert.deepEqual(bioErrors(bio), []);
});

test('20 and 100 words are accepted; 19 and 101 are rejected with the same text', () => {
  assert.deepEqual(bioErrors(words(BIO_MIN_WORDS)), []);
  assert.deepEqual(bioErrors(words(BIO_MAX_WORDS)), []);
  assert.deepEqual(bioErrors(words(BIO_MIN_WORDS - 1)), [BIO_WORD_COUNT_ERROR]);
  assert.deepEqual(bioErrors(words(BIO_MAX_WORDS + 1)), [BIO_WORD_COUNT_ERROR]);
  assert.equal(BIO_WORD_COUNT_ERROR, 'bio must be between 20 and 100 words');
});

test('an omitted or blank bio stays accepted (the field is optional)', () => {
  assert.deepEqual(bioErrors(undefined), []);
  assert.deepEqual(bioErrors(''), []);
  assert.deepEqual(bioErrors('   '), []);
});

test('words are runs of non-whitespace; tabs and newlines separate them', () => {
  assert.equal(countBioWords('a  b\tc\nd'), 4);
  assert.equal(countBioWords('   '), 0);
});

test('a bio past the character cap is rejected', () => {
  assert.ok(bioErrors('x'.repeat(BIO_MAX_CHARACTERS + 1)).length >= 1);
});
