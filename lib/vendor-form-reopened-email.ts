import React from 'react';

import type { DeployEnv } from '@/lib/deploy-env';
import { sanitiseEchoedLabel, sanitiseEchoedName } from '@/lib/email-echo-sanitise';
import { mailerFor, NOS_FORMS_FROM_ADDRESS } from '@/lib/email';
import VendorFormReopened from '@/emails/VendorFormReopened';

/** Emails the vendor the new code and link after an admin reopens their registration form. */
export interface VendorFormReopenedInput {
  env: DeployEnv;
  businessName: string;
  contactPersonName: string;
  contactEmail: string;
  registrationCode: string;
  registrationLink: string;
}

export interface VendorFormReopenedMailer {
  send(args: { to: string; subject: string; react: React.ReactElement }): Promise<void>;
}

export async function sendVendorFormReopenedEmail(
  input: VendorFormReopenedInput,
  deps: { mailer?: VendorFormReopenedMailer } = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);
  await mailer.send({
    to: input.contactEmail,
    subject: 'Your SAOC vendor registration is open for corrections',
    react: React.createElement(VendorFormReopened, {
      businessName: sanitiseEchoedLabel(input.businessName),
      contactPersonName: sanitiseEchoedName(input.contactPersonName),
      registrationCode: input.registrationCode,
      registrationLink: input.registrationLink,
    }),
    from: NOS_FORMS_FROM_ADDRESS,
    site: 'nos',
  });
}
