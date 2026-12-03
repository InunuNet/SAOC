import assert from 'node:assert/strict';
import test from 'node:test';

import { sastDisplayDate } from './sast-date.ts';

// round2 BUG 22: toLocaleDateString() used the machine zone, so server and browser disagreed.
test('late evening UTC is already tomorrow in South Africa', () => {
  const rendered = sastDisplayDate(new Date('2026-12-03T23:30:00Z'));
  assert.equal(rendered, new Date('2026-12-04T12:00:00Z').toLocaleDateString('en-ZA', { timeZone: 'UTC' }));
});

test('the rendered date does not depend on the process time zone', () => {
  const instant = new Date('2026-12-03T23:30:00Z');
  const original = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    const west = sastDisplayDate(instant);
    process.env.TZ = 'Pacific/Auckland';
    const east = sastDisplayDate(instant);
    assert.equal(west, east);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});
