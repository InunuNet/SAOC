import assert from 'node:assert/strict';
import test from 'node:test';

import { PLANT_ENTRY_CLOSED_ERROR, isDefinitiveAnswer } from './plant-entry-messages.ts';

const STATUSES = [200, 201, 400, 401, 403, 404, 413, 429, 500, 502, 503, 504];
const CODES: Array<string | undefined> = [undefined, PLANT_ENTRY_CLOSED_ERROR, 'something-else'];

/** The rule written out per case; the function must agree on every (status, code, flag). */
function expected(status: number, code: string | undefined, flag: boolean): boolean {
  if (status === 201) return true;
  if (status === 403 && code === PLANT_ENTRY_CLOSED_ERROR) return true;
  if (flag) return false;
  return status === 400 || status === 413 || status === 429;
}

test('isDefinitiveAnswer: every (status, code, flag) combination', () => {
  for (const status of STATUSES) {
    for (const code of CODES) {
      for (const flag of [false, true]) {
        assert.equal(
          isDefinitiveAnswer(status, code, flag),
          expected(status, code, flag),
          `${status} ${String(code)} flag=${flag}`,
        );
      }
    }
  }
});

test('isDefinitiveAnswer: once an attempt was indeterminate only 201 and the closed refusal end the lock', () => {
  const ending = STATUSES.flatMap((status) => CODES.map((code) => [status, code] as const)).filter(
    ([status, code]) => isDefinitiveAnswer(status, code, true),
  );
  assert.deepEqual(
    ending.map(([status, code]) => `${status}:${String(code)}`).sort(),
    ['201:undefined', '201:plant-entry-closed', '201:something-else', '403:plant-entry-closed'].sort(),
  );
});
