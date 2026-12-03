import assert from 'node:assert/strict';
import test from 'node:test';

import { REPEAT_SCAN_IGNORE_MS, isRepeatOfAdmitted } from './door-repeat-scan';

const CODE = 'SAOC-2027-ABCD2345EFGH';

test('nothing admitted yet: not a repeat', () => {
  assert.equal(isRepeatOfAdmitted(null, CODE, 1000), false);
});

test('the same code 4 seconds after admission is ignored', () => {
  assert.equal(isRepeatOfAdmitted({ code: CODE, at: 0 }, CODE, 4000), true);
});

test('the same code just before 10 seconds is ignored, at 10 seconds it is sent', () => {
  assert.equal(isRepeatOfAdmitted({ code: CODE, at: 0 }, CODE, REPEAT_SCAN_IGNORE_MS - 1), true);
  assert.equal(isRepeatOfAdmitted({ code: CODE, at: 0 }, CODE, REPEAT_SCAN_IGNORE_MS), false);
});

test('a different code is never ignored', () => {
  assert.equal(isRepeatOfAdmitted({ code: CODE, at: 0 }, 'SAOC-2027-ZZZZ2345EFGH', 1000), false);
});
