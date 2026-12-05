import assert from 'node:assert/strict';
import test from 'node:test';

import { trimEventText, validateEventSubmission } from './event-submission-guard.ts';

// round2 BUG 24: the date check compares South African calendar days, not UTC midnight.

const BASE = {
  title: 'Spring show',
  kind: 'show',
  venue: 'Town hall',
  location: 'Stellenbosch',
  description: 'A show of cultivated orchids for members.',
};

function dateOk(date: string, now: string): boolean {
  return validateEventSubmission({ ...BASE, date }, new Date(now)).ok;
}

test('an event today (SAST) is accepted at any hour', () => {
  // 08:00 SAST, 12:00 SAST and 23:30 SAST on 2026-12-10.
  for (const now of ['2026-12-10T06:00:00Z', '2026-12-10T10:00:00Z', '2026-12-10T21:30:00Z']) {
    assert.equal(dateOk('2026-12-10', now), true, now);
  }
});

test('yesterday (SAST) is refused at any hour, including 00:00 to 02:00 SAST', () => {
  // 00:30 SAST on 2026-12-10 is still 2026-12-09 in UTC.
  for (const now of ['2026-12-09T22:30:00Z', '2026-12-10T10:00:00Z', '2026-12-10T21:30:00Z']) {
    assert.equal(dateOk('2026-12-09', now), false, now);
  }
});

test('tomorrow is accepted and a bad end date is still refused', () => {
  assert.equal(dateOk('2026-12-11', '2026-12-10T21:30:00Z'), true);
  const result = validateEventSubmission(
    { ...BASE, date: '2026-12-11', endDate: '2026-12-10' },
    new Date('2026-12-10T10:00:00Z'),
  );
  assert.equal(result.ok, false);
});

test('title, venue and description are trimmed before they are stored', () => {
  assert.deepEqual(trimEventText({ title: '  A ', venue: ' B\n', description: '\tC  ' }), {
    title: 'A',
    venue: 'B',
    description: 'C',
  });
});
