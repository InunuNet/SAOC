import type { DeployEnv } from '@/lib/deploy-env';
import React from 'react';

import { mailerFor, FORMS_FROM_ADDRESS } from '@/lib/email';
import { resolveAdminNoticeRecipients, sendToAllRecipients } from '@/lib/admin-recipients';
import VendorSubmissionAdminNotice from '@/emails/VendorSubmissionAdminNotice';

/**
 * G1 (vendor-flow-notifications) -- admin notice fired when a full vendor registration is
 * submitted. Identical shape to lib/vendor-application-admin-notice.ts. Recipients resolve
 * EXCLUSIVELY via `resolveAdminNoticeRecipients('nos', [], { env })` -- never from the vendor's own submitted
 * contactEmail/businessName/contactPersonName.
 *
 * The ONLY `console.*` call permitted in this file is a single, non-PII `console.warn` fired
 * when the resolved recipient list is empty.
 */

export interface VendorSubmissionAdminNoticeInput {
  /** Environment this mail belongs to (split F5): caps beta mail, picks the notice audience. */
  env: DeployEnv;
  businessName: string;
  contactPersonName: string;
  vendorSubmissionId: string;
  reviewUrl: string;
  /** True when the registration email differs from the application's: adds one line. */
  emailMismatch?: boolean;
}

/** Deliberately narrow -- matches only what lib/email.ts's real `sendEmail` already satisfies
 *  structurally, same pattern as every other vendor-email sender's mailer interface. */
export interface VendorSubmissionAdminNoticeMailer {
  send(args: { to: string; subject: string; react: React.ReactElement }): Promise<void>;
}

export interface SendVendorSubmissionAdminNoticeDeps {
  mailer?: VendorSubmissionAdminNoticeMailer;
}

export async function sendVendorSubmissionAdminNoticeEmail(
  input: VendorSubmissionAdminNoticeInput,
  deps: SendVendorSubmissionAdminNoticeDeps = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);
  const recipients = resolveAdminNoticeRecipients('nos', [], { env: input.env });

  if (recipients.length === 0) {
    console.warn(
      '[vendor-submission-admin-notice] ADMIN_EMAIL_ALLOWLIST resolved zero recipients — no admin notice sent.',
    );
    return;
  }

  const react = React.createElement(VendorSubmissionAdminNotice, {
    businessName: input.businessName,
    contactPersonName: input.contactPersonName,
    vendorSubmissionId: input.vendorSubmissionId,
    reviewUrl: input.reviewUrl,
    emailMismatch: input.emailMismatch === true,
  });

  await sendToAllRecipients(recipients, (to) =>
      mailer.send({
        to,
        subject: 'New vendor registration submitted — SAOC',
        react,
        from: FORMS_FROM_ADDRESS,
      }),
  );
}
