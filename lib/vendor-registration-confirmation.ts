import type { DeployEnv } from '@/lib/deploy-env';
import React from 'react';

import { sanitiseEchoedLabel, sanitiseEchoedName } from '@/lib/email-echo-sanitise';
import { mailerFor, NOS_FORMS_FROM_ADDRESS } from '@/lib/email';
import VendorRegistrationConfirmation from '@/emails/VendorRegistrationConfirmation';

/**
 * Confirmation email for POST /api/vendors/register (mission vendor-registration F5). See
 * contracts/golden/vendor-f5-register-route/README.md for the full decision record.
 *
 * `deps.mailer` defaults to the REAL lib/email.ts `sendEmail` export -- same injectable-fake
 * pattern as lib/confirmation-email.ts's `ConfirmationEmailMailer`, so a fixture test needs
 * zero Resend adapter code.
 *
 * Contains no logging call of any kind anywhere in its body: businessName/contactEmail are
 * POPIA-relevant submitter PII and must never reach a log line -- see the golden README's
 * "design constraint 5" and its static source check.
 *
 * Round 1 F6: the email no longer carries an "Upload your product photos" link -- the logo and
 * photos are uploaded on the Marketing page before the form is submitted.
 */

export interface VendorRegistrationConfirmationInput {
  /** Environment this mail belongs to (split F5): caps beta mail, picks the notice audience. */
  env: DeployEnv;
  businessName: string;
  contactPersonName: string;
  contactEmail: string;
  vendorSubmissionId?: string;
}

/** Deliberately narrow -- matches only what lib/email.ts's real `sendEmail` already satisfies
 *  structurally, same pattern as ConfirmationEmailMailer. */
export interface VendorRegistrationConfirmationMailer {
  send(args: { to: string; subject: string; react: React.ReactElement }): Promise<void>;
}

export interface SendVendorRegistrationConfirmationDeps {
  mailer?: VendorRegistrationConfirmationMailer;
}

export async function sendVendorRegistrationConfirmationEmail(
  input: VendorRegistrationConfirmationInput,
  deps: SendVendorRegistrationConfirmationDeps = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);

  await mailer.send({
    to: input.contactEmail,
    subject: 'We received your vendor registration — SAOC',
    react: React.createElement(VendorRegistrationConfirmation, {
      businessName: sanitiseEchoedLabel(input.businessName),
      contactPersonName: sanitiseEchoedName(input.contactPersonName),
    }),
    from: NOS_FORMS_FROM_ADDRESS,
    site: 'nos',
  });
}
