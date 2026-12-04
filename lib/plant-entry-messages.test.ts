import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PLANT_ENTRY_CLOSED_ERROR,
  PLANT_ENTRY_ERROR_RATE_LIMITED,
  PLANT_ENTRY_ERROR_SUBMIT_FAILED,
  classifyAnswer,
} from './plant-entry-messages.ts';

const STATUSES = [200, 201, 202, 204, 400, 401, 403, 404, 413, 429, 500, 502, 503, 504];
const GOOD = { success: true, growerCode: 'AB12', plantIds: ['AB12-1', 'AB12-2'] };
const BODIES: Array<[string, unknown]> = [
  ['good', GOOD],
  ['closed', { success: false, error: PLANT_ENTRY_CLOSED_ERROR }],
  ['other error', { success: false, error: 'something-else' }],
  ['field errors', { success: false, fieldErrors: ['name is required'] }],
  ['no growerCode', { success: true, plantIds: ['AB12-1'] }],
  ['empty growerCode', { success: true, growerCode: '', plantIds: ['AB12-1'] }],
  ['empty plantIds', { success: true, growerCode: 'AB12', plantIds: [] }],
  ['plantIds not strings', { success: true, growerCode: 'AB12', plantIds: [1, 2] }],
  ['plantIds not an array', { success: true, growerCode: 'AB12', plantIds: 'AB12-1' }],
  ['success not true', { growerCode: 'AB12', plantIds: ['AB12-1'] }],
  ['unparseable', undefined],
  ['array', []],
  ['null', null],
];

/** The rule written out per case; classifyAnswer must agree on every (status, body, flag). */
function expectedKind(status: number, name: string, flag: boolean): string {
  if (status === 201 && name === 'good') return 'success';
  if (status === 403 && name === 'closed') return 'closed';
  if (flag) return 'indeterminate';
  return [400, 413, 429].includes(status) ? 'refused-unlock' : 'indeterminate';
}

test('classifyAnswer: every status x body shape x flag gives exactly the expected kind', () => {
  for (const status of STATUSES) {
    for (const [name, body] of BODIES) {
      for (const flag of [false, true]) {
        assert.equal(
          classifyAnswer(status, body, flag).kind,
          expectedKind(status, name, flag),
          `${status} ${name} flag=${flag}`,
        );
      }
    }
  }
});

test('classifyAnswer: a 2xx that is not a 201 with a good body is never a success', () => {
  for (const status of [200, 202, 204]) {
    const answer = classifyAnswer(status, GOOD, false);
    assert.deepEqual(answer, { kind: 'indeterminate', message: PLANT_ENTRY_ERROR_SUBMIT_FAILED });
  }
});

test('classifyAnswer: a 201 with a malformed body is indeterminate', () => {
  for (const [name, body] of BODIES.filter(([label]) => label !== 'good')) {
    assert.equal(classifyAnswer(201, body, false).kind, 'indeterminate', name);
  }
});

test('classifyAnswer: the result carries the code and ids, and the message follows the same result', () => {
  assert.deepEqual(classifyAnswer(201, GOOD, true), {
    kind: 'success',
    growerCode: 'AB12',
    plantIds: ['AB12-1', 'AB12-2'],
  });
  assert.deepEqual(classifyAnswer(429, { error: 'x' }, true), {
    kind: 'indeterminate',
    message: PLANT_ENTRY_ERROR_RATE_LIMITED,
  });
  assert.deepEqual(classifyAnswer(400, { fieldErrors: ['name is required', 7] }, false), {
    kind: 'refused-unlock',
    message: PLANT_ENTRY_ERROR_SUBMIT_FAILED,
    fieldErrors: [],
  });
  assert.deepEqual(classifyAnswer(400, { fieldErrors: ['name is required'] }, false), {
    kind: 'refused-unlock',
    message: PLANT_ENTRY_ERROR_SUBMIT_FAILED,
    fieldErrors: ['name is required'],
  });
});

test('classifyAnswer: once an attempt was indeterminate only a good 201 and the closed refusal end the lock', () => {
  const ending: string[] = [];
  for (const status of STATUSES) {
    for (const [name, body] of BODIES) {
      if (['success', 'closed'].includes(classifyAnswer(status, body, true).kind)) {
        ending.push(`${status}:${name}`);
      }
    }
  }
  assert.deepEqual(ending.sort(), ['201:good', '403:closed']);
});
