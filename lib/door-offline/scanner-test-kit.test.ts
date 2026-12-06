// settleUntil is the harness's wait for real async work, so it is tested on its own.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { settleUntil } from './scanner-test-kit';

const SLOW_CONDITION_MS = 3_000;
const SHORT_LIMIT_MS = 200;

describe('settleUntil', () => {
  it('waits in real time for a condition that turns true after about 3 s', async () => {
    let ready = false;
    const timer = setTimeout(() => (ready = true), SLOW_CONDITION_MS);
    try {
      await settleUntil(() => ready, 'the slow condition');
      assert.equal(ready, true);
    } finally {
      clearTimeout(timer);
    }
  });

  it('resolves for a condition already true even when the deadline has already elapsed', async () => {
    await settleUntil(() => true, 'an already-true condition', 0);
  });

  it('throws, naming the condition and the elapsed time, when it never turns true', async () => {
    await assert.rejects(
      settleUntil(() => false, 'a never-true condition', SHORT_LIMIT_MS),
      /settleUntil: "a never-true condition" still false after \d+ ms of real time/
    );
  });
});
