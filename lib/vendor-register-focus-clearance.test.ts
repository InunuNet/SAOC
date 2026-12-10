import assert from 'node:assert/strict';
import test from 'node:test';

import { needsScrollClearOfBar } from './vendor-register-focus-clearance';

const BAR_TOP = 700;

test('a control wholly above the bar needs no scroll', () => {
  assert.equal(needsScrollClearOfBar({ top: 100, bottom: 300 }, BAR_TOP), false);
});

test('a control whose bottom edge just meets the bar top needs no scroll', () => {
  assert.equal(needsScrollClearOfBar({ top: 500, bottom: BAR_TOP }, BAR_TOP), false);
});

test('a control partly under the bar is scrolled', () => {
  assert.equal(needsScrollClearOfBar({ top: 600, bottom: 760 }, BAR_TOP), true);
});

test('a control partly off-screen below the bar is scrolled', () => {
  assert.equal(needsScrollClearOfBar({ top: 650, bottom: 1100 }, BAR_TOP), true);
});

test('a control entirely below the viewport is scrolled', () => {
  assert.equal(needsScrollClearOfBar({ top: 900, bottom: 1000 }, BAR_TOP), true);
});
