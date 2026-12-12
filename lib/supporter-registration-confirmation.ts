import type { DeployEnv } from '@/lib/deploy-env';
import React from 'react';

import { sanitiseEchoedName } from '@/lib/email-echo-sanitise';
import { mailerFor, NOS_FORMS_FROM_ADDRESS } from '@/lib/email';
import type { Site } from '@/lib/site-hosts';
import SupporterRegistrationConfirmation from '@/emails/SupporterRegistrationConfirmation';

/**
 * Double-opt-in confirmation email for POST /api/supporters/register (mission
 * public-supporter-registration, F1). See
 * .agent/memory/project/specs/public-supporter-registration/goldens/README.md for the full
 * decision record.
 *
 * `deps.mailer` defaults to the REAL lib/email.ts `sendEmail` export -- same injectable-fake
 * pattern as lib/vendor-registration-confirmation.ts, so a fixture test needs zero Resend
 * adapter code.
 *
 * Contains no logging call of any kind anywhere in its body: `input.to`/`input.firstName` are
 * POPIA-relevant registrant PII and must never reach a log line.
 */

export interface SupporterRegistrationConfirmationInput {
  /** Environment this mail belongs to (split F5): caps beta mail, picks the notice audience. */
  env: DeployEnv;
  to: string;
  firstName: string | null;
  /** Absolute URL, e.g. https://saoc.co.za/api/supporters/confirm?token=... */
  confirmUrl: string;
}

/** Deliberately narrow -- matches only what lib/email.ts's real `sendEmail` already satisfies
 *  structurally. */
export interface SupporterRegistrationConfirmationMailer {
  send(args: {
    to: string;
    subject: string;
    react: React.ReactElement;
    from: string;
    site?: Site;
  }): Promise<void>;
}

export interface SendSupporterRegistrationConfirmationDeps {
  mailer?: SupporterRegistrationConfirmationMailer;
}

export async function sendSupporterRegistrationConfirmationEmail(
  input: SupporterRegistrationConfirmationInput,
  deps: SendSupporterRegistrationConfirmationDeps = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);

  await mailer.send({
    to: input.to,
    subject: 'Confirm your SAOC supporter registration',
    react: React.createElement(SupporterRegistrationConfirmation, {
      firstName: input.firstName === null ? null : sanitiseEchoedName(input.firstName),
      confirmUrl: input.confirmUrl,
    }),
    from: NOS_FORMS_FROM_ADDRESS,
    site: 'nos',
  });
}
