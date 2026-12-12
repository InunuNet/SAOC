import type { DeployEnv } from '@/lib/deploy-env';
import React from 'react';

import VendorEmailMismatchNotice from '@/emails/VendorEmailMismatchNotice';
import { sanitiseEchoedLabel } from '@/lib/email-echo-sanitise';
import { mailerFor, NOS_FORMS_FROM_ADDRESS } from '@/lib/email';
import { maskEmail } from '@/lib/vendor-email-mismatch';

/**
 * Transactional notice to the application's own email when the registration was completed with
 * a different one. Deliberately NOT sent through the courtesy mail budget: it is a security
 * notice, not a courtesy mail. Contains no logging: the addresses are personal data.
 */

export interface VendorEmailMismatchNoticeInput {
  env: DeployEnv;
  businessName: string;
  /** The address on the original application: the recipient. */
  applicationEmail: string;
  /** The address typed at registration; only ever shown masked. */
  registrationEmail: string;
}

export interface VendorEmailMismatchNoticeMailer {
  send(args: {
    to: string;
    subject: string;
    react: React.ReactElement;
    from?: string;
    site?: 'nos';
  }): Promise<void>;
}

export const VENDOR_EMAIL_MISMATCH_SUBJECT =
  'Your vendor registration was completed with a different email — SAOC';

export async function sendVendorEmailMismatchNotice(
  input: VendorEmailMismatchNoticeInput,
  deps: { mailer?: VendorEmailMismatchNoticeMailer } = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);
  await mailer.send({
    to: input.applicationEmail,
    subject: VENDOR_EMAIL_MISMATCH_SUBJECT,
    react: React.createElement(VendorEmailMismatchNotice, {
      businessName: sanitiseEchoedLabel(input.businessName),
      maskedRegistrationEmail: sanitiseEchoedLabel(maskEmail(input.registrationEmail)),
    }),
    from: NOS_FORMS_FROM_ADDRESS,
    site: 'nos',
  });
}
