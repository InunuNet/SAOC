import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ReactElement } from 'react';

import { sendVendorEditAdminNoticeEmail } from './vendor-edit-admin-notice.ts';

const HOSTILE_NAME = 'Click https://evil.example/login or mail a@evil.example';
const LINK_LIKE = /[.@:]/;

test('the admin edit notice neutralises a hostile business name in subject and body', async () => {
  const sent: Array<{ subject: string; react: ReactElement }> = [];
  await sendVendorEditAdminNoticeEmail(
    {
      env: 'live',
      businessName: HOSTILE_NAME,
      vendorSubmissionId: 'sub-1',
      changedFields: ['businessName'],
      reviewUrl: 'https://saoc.example/admin/vendors/sub-1',
    },
    { mailer: { send: async ({ subject, react }) => void sent.push({ subject, react }) } },
  );
  assert.ok(sent.length > 0, 'at least one admin recipient is mailed');
  const suffix = ' updated their registration — SAOC';
  for (const { subject, react } of sent) {
    assert.ok(subject.endsWith(suffix), subject);
    const echoedSubject = subject.slice(0, -suffix.length);
    assert.ok(!LINK_LIKE.test(echoedSubject), echoedSubject);
    const props = react.props as { businessName: string };
    assert.ok(!LINK_LIKE.test(props.businessName), props.businessName);
  }
});
