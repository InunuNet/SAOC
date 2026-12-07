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

test('door-test panel date field carries the day label, not Ticket type', () => {
  const dayLabel = PANEL.indexOf('{DAY_LABEL}</span>');
  assert.ok(dayLabel > 0, 'the date field has a visible day label');
  const field = PANEL.slice(dayLabel, PANEL.indexOf('</label>', dayLabel));
  assert.match(field, /type="date"/);
  assert.doesNotMatch(field, /TYPE_LABEL/);
});

test('door-test panel fields have visible labels and no placeholders', () => {
  assert.doesNotMatch(PANEL, /placeholder=/);
  assert.doesNotMatch(PANEL, /aria-label=/);
  for (const label of ['TYPE_LABEL', 'NAME_LABEL', 'EMAIL_LABEL', 'DAY_LABEL']) {
    assert.match(PANEL, new RegExp(`\\{${label}\\}</span>`));
  }
  assert.match(PANEL, /<div role="status"/);
});
