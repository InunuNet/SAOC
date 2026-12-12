import React from 'react';

import { sanitiseEchoedLabel, sanitiseEchoedSubject } from '@/lib/email-echo-sanitise';
import { mailerFor, FORMS_FROM_ADDRESS } from '@/lib/email';
import type { DeployEnv } from '@/lib/deploy-env';
import { resolveAdminNoticeRecipients, sendToAllRecipients } from '@/lib/admin-recipients';
import { vendorEditFieldLabels } from '@/lib/vendor-edit-field-labels';
import VendorEditAdminNotice from '@/emails/VendorEditAdminNotice';

/**
 * Admin notice when a vendor corrects their registration. Same shape and recipients as
 * lib/vendor-submission-admin-notice.ts (resolved from the admin allowlist, never from vendor
 * input). The only log line is a non-PII warning when no recipient resolves.
 */
export interface VendorEditAdminNoticeInput {
  env: DeployEnv;
  businessName: string;
  vendorSubmissionId: string;
  changedFields: string[];
  reviewUrl: string;
}

export interface VendorEditAdminNoticeMailer {
  send(args: { to: string; subject: string; react: React.ReactElement }): Promise<void>;
}

export async function sendVendorEditAdminNoticeEmail(
  input: VendorEditAdminNoticeInput,
  deps: { mailer?: VendorEditAdminNoticeMailer } = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);
  const recipients = resolveAdminNoticeRecipients('nos', [], { env: input.env });
  if (recipients.length === 0) {
    console.warn('[vendor-edit-admin-notice] ADMIN_EMAIL_ALLOWLIST resolved zero recipients; no notice sent.');
    return;
  }
  const react = React.createElement(VendorEditAdminNotice, {
    businessName: sanitiseEchoedLabel(input.businessName),
    vendorSubmissionId: input.vendorSubmissionId,
    changedFieldLabels: vendorEditFieldLabels(input.changedFields),
    reviewUrl: input.reviewUrl,
  });
  await sendToAllRecipients(recipients, (to) =>
    mailer.send({
      to,
      subject: `${sanitiseEchoedSubject(input.businessName)} updated their registration — SAOC`,
      react,
      from: FORMS_FROM_ADDRESS,
    }),
  );
}
