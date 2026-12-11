import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decideStandRecheck,
  STAND_RECHECK_INTERVAL_MS,
  STAND_RECHECK_MAX_TRIES,
} from './vendor-stand-recheck';

test('refreshes while under the cap and the tab is visible', () => {
  assert.equal(decideStandRecheck({ triesDone: 0, tabVisible: true }), 'refresh');
  assert.equal(
    decideStandRecheck({ triesDone: STAND_RECHECK_MAX_TRIES - 1, tabVisible: true }),
    'refresh',
  );
});

test('stops at the cap, hidden or not', () => {
  const atCap = STAND_RECHECK_MAX_TRIES;
  assert.equal(decideStandRecheck({ triesDone: atCap, tabVisible: true }), 'stop');
  assert.equal(decideStandRecheck({ triesDone: atCap, tabVisible: false }), 'stop');
});

test('waits without spending a try while the tab is hidden', () => {
  assert.equal(decideStandRecheck({ triesDone: 3, tabVisible: false }), 'wait');
});

test('twelve tries at five seconds is about one minute', () => {
  assert.equal(STAND_RECHECK_MAX_TRIES * STAND_RECHECK_INTERVAL_MS, 60_000);
});
