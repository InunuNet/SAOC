import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ReactElement } from 'react';

import { sendVendorFormReopenedEmail } from './vendor-form-reopened-email.ts';

const LINK_LIKE = /[.@:]/;

test('the reopened-form email sanitises the echoed business and contact names', async () => {
  const sent: ReactElement[] = [];
  await sendVendorFormReopenedEmail(
    {
      env: 'live',
      businessName: 'Pay now at evil.example/login',
      contactPersonName: 'visit www.evil.example',
      contactEmail: 'vendor@gmail.com',
      registrationCode: 'ABCD-EFGH',
      registrationLink: 'https://saoc.example/register',
    },
    { mailer: { send: async ({ react }) => void sent.push(react) } },
  );
  assert.equal(sent.length, 1);
  const props = sent[0].props as { businessName: string; contactPersonName: string };
  assert.ok(!LINK_LIKE.test(props.businessName), props.businessName);
  assert.ok(!LINK_LIKE.test(props.contactPersonName), props.contactPersonName);
});
