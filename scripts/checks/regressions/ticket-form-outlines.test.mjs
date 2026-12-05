// Regression test: ticket and unsubscribe field outlines use the 3:1 token (round-2 G2, WCAG
// 1.4.11). A resting outline of border-rule is 1.38:1; border-muted is 5.19:1. Focus darkens.
//   node --test scripts/checks/regressions/ticket-form-outlines.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const ROOT = new URL('../../../', import.meta.url);
const read = (file) => readFileSync(new URL(file, ROOT), 'utf8');

const FIELD_FILES = [
  'components/tickets/TicketFormField.tsx',
  'components/tickets/SocietyDropdown.tsx',
  'components/newsletter/UnsubscribeByEmailForm.tsx',
  'components/vendors/VendorRegistrationCodeEntryForm.tsx',
];

test('field outlines use border-muted and never the pale border-rule or ink/40 focus', () => {
  for (const file of FIELD_FILES) {
    const source = read(file);
    assert.match(source, /border-muted/, `${file} uses border-muted`);
    assert.doesNotMatch(source, /border-rule/, `${file} still uses border-rule`);
    assert.doesNotMatch(source, /border-ink\/40/, `${file} still uses the pale focus border`);
  }
});

test('ticket field focus border is ink and the error border survives', () => {
  const source = read('components/tickets/TicketFormField.tsx');
  assert.match(source, /focus:border-ink(?![/\w-])/);
  assert.match(source, /aria-invalid:border-error/);
});

test('NOS sponsor enquiry override draws its outline with the muted token', () => {
  const css = read('app/(nos)/national-show/nos-structure.css');
  const block = css.match(/\[data-sponsor-enquiry='nos'\] input:not\(\[type='checkbox'\]\)[^}]*\}/);
  assert.ok(block, 'sponsor enquiry field rule found');
  assert.match(block[0], /border: 1px solid var\(--muted\)/);
});

test('NOS sponsor enquiry restates the error border unlayered, so it beats the layered utility', () => {
  const css = read('app/(nos)/national-show/nos-structure.css');
  const rule = css.match(/(?:\.nos-theme \[data-sponsor-enquiry='nos'\] [^,{]*\[aria-invalid='true'\],?\s*)+\{[^}]*\}/);
  assert.ok(rule, 'aria-invalid override found for the sponsor enquiry fields');
  for (const field of ["input:not([type='checkbox'])", 'select', 'textarea']) {
    assert.ok(rule[0].includes(`${field}[aria-invalid='true']`), `${field} covered`);
  }
  assert.match(rule[0], /border-color: var\(--color-error\)/);
});
