import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

// No component test harness exists in this repo, so these rows read the panel source: the
// success branch must blank the recipient fields (designer F7) so a second press cannot issue
// a duplicate, and the date field must carry the checkout's day label, not "Ticket type" (F6).
const PANEL = readFileSync(
  join(process.cwd(), 'components/admin/DoorTestTicketsPanel.tsx'),
  'utf8'
);

test('door-test panel blanks name and email after a successful send', () => {
  const afterSuccess = PANEL.slice(PANEL.indexOf('setReferences(answer.tickets'));
  const beforeCatch = afterSuccess.slice(0, afterSuccess.indexOf('} catch'));
  assert.match(beforeCatch, /setName\(''\)/);
  assert.match(beforeCatch, /setEmail\(''\)/);
});

test('door-test panel date field is not named Ticket type', () => {
  const dateField = PANEL.slice(PANEL.indexOf('type="date"'));
  const label = dateField.slice(0, dateField.indexOf('/>'));
  assert.match(label, /aria-label=\{DAY_LABEL\}/);
  assert.doesNotMatch(label, /TYPE_LABEL/);
});
