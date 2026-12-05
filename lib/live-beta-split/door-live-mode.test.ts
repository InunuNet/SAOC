/**
 * live-beta-split F4 -- the one door rule. doorIsLiveMode(env) is true for live and unknown
 * (door golden: an unknown check-in environment maps to live) and false for beta and local, so
 * a beta or local door admits test-stamped tickets and a live or unknown door refuses them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { doorIsLiveMode } from '../deploy-env';

test('live door is in live mode', () => {
  assert.equal(doorIsLiveMode('live'), true);
});

test('beta door is not in live mode', () => {
  assert.equal(doorIsLiveMode('beta'), false);
});

test('local door is not in live mode, so it admits local test-stamped tickets', () => {
  assert.equal(doorIsLiveMode('local'), false);
});

test('unknown door maps to live mode', () => {
  assert.equal(doorIsLiveMode('unknown'), true);
});
