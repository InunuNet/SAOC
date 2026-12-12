import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';

import { sendVendorEmailMismatchNotice, VENDOR_EMAIL_MISMATCH_SUBJECT } from './vendor-email-mismatch-notice.ts';
import { ADMIN_EMAIL_MISMATCH_LINE } from '../emails/VendorSubmissionAdminNotice.tsx';

test('the notice goes to the application address and shows the registration address masked', async () => {
  const sent: Array<{ to: string; subject: string; react: React.ReactElement }> = [];
  await sendVendorEmailMismatchNotice(
    {
      env: 'live',
      businessName: 'Cape Orchids',
      applicationEmail: 'original@example.com',
      registrationEmail: 'jane@gmail.com',
    },
    { mailer: { send: async (args) => void sent.push(args) } },
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'original@example.com');
  assert.equal(sent[0].subject, VENDOR_EMAIL_MISMATCH_SUBJECT);
  const props = sent[0].react.props as { businessName: string; maskedRegistrationEmail: string };
  assert.equal(props.businessName, 'Cape Orchids');
  assert.equal(props.maskedRegistrationEmail, 'j***\uFF20gmail\u2024com');
  assert.ok(!JSON.stringify(sent[0].react.props).includes('jane@gmail.com'));
});

test('the admin line is the one new sentence', () => {
  assert.equal(
    ADMIN_EMAIL_MISMATCH_LINE,
    'The email used for this registration differs from the one on the vendor’s application.',
  );
});
