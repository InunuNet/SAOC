import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { approvalEmailNotice, APPROVAL_EMAIL_FAILED_MESSAGE } from './vendor-review-email-notice';

function source(relative: string): string {
  return readFileSync(path.join(process.cwd(), relative), 'utf8');
}

test('a delivered approval email reports emailSent true and no error', () => {
  assert.deepEqual(approvalEmailNotice(true), { emailSent: true });
});

test('a failed approval email reports emailSent false with the admin message', () => {
  assert.deepEqual(approvalEmailNotice(false), {
    emailSent: false,
    emailError: APPROVAL_EMAIL_FAILED_MESSAGE,
  });
});

test('both review routes put the notice in their success response', () => {
  for (const route of [
    'app/api/admin/vendors/applications/[id]/review/route.ts',
    'app/api/admin/vendors/[id]/review/route.ts',
  ]) {
    assert.ok(source(route).includes('approvalEmailNotice('), `${route} must report email failure`);
  }
});

test('both review tables show emailError in the existing banner', () => {
  for (const table of [
    'components/admin/VendorApplicationReviewTable.tsx',
    'components/admin/VendorReviewTable.tsx',
  ]) {
    const text = source(table);
    const handler = text.slice(text.indexOf('async function handleAction'));
    assert.ok(handler.includes('body.emailError'), `${table} handleAction must surface emailError`);
  }
});
