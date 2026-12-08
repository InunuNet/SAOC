import type { DeployEnv } from '@/lib/deploy-env';
import React from 'react';

import { mailerFor, FORMS_FROM_ADDRESS } from '@/lib/email';
import { resolveAdminNoticeRecipients, sendToAllRecipients } from '@/lib/admin-recipients';
import VendorPaymentAdminNotice from '@/emails/VendorPaymentAdminNotice';
import type { VendorPaymentExceptionKind } from '@/emails/VendorPaymentAdminNotice';

export const VENDOR_PAYMENT_EXCEPTION_SUBJECT = 'Vendor stand payment needs checking — SAOC';
export const VENDOR_PAYMENT_RECEIVED_SUBJECT = 'Vendor stand payment received — SAOC';

/**
 * G1 (vendor-flow-notifications) -- admin notice fired when a vendor's stand payment settles as
 * 'paid'. Identical shape to lib/vendor-application-admin-notice.ts. Recipients resolve
 * EXCLUSIVELY via `resolveAdminNoticeRecipients('nos', [], { env })` -- never from the vendor's own submitted
 * contactEmail/businessName/contactPersonName.
 *
 * The ONLY `console.*` call permitted in this file is a single, non-PII `console.warn` fired
 * when the resolved recipient list is empty.
 */

export interface VendorPaymentAdminNoticeInput {
  /** Environment this mail belongs to (split F5): caps beta mail, picks the notice audience. */
  env: DeployEnv;
  businessName: string;
  contactPersonName: string;
  standOrderRef: string;
  reviewUrl: string;
  /** SEC-22 (D6): set when the payment did not settle the stand and needs a manual check. */
  exception?: VendorPaymentExceptionKind;
  gatewayPaymentId?: string | null;
  grossAmountCents?: number | null;
  /** Names the merchant dashboard in the exception wording. */
  gatewayName?: string | null;
}

/** Deliberately narrow -- matches only what lib/email.ts's real `sendEmail` already satisfies
 *  structurally, same pattern as every other vendor-email sender's mailer interface. */
export interface VendorPaymentAdminNoticeMailer {
  send(args: { to: string; subject: string; react: React.ReactElement }): Promise<void>;
}

export interface SendVendorPaymentAdminNoticeDeps {
  mailer?: VendorPaymentAdminNoticeMailer;
}

export async function sendVendorPaymentAdminNoticeEmail(
  input: VendorPaymentAdminNoticeInput,
  deps: SendVendorPaymentAdminNoticeDeps = {},
): Promise<void> {
  const mailer = deps.mailer ?? mailerFor(input.env);
  const recipients = resolveAdminNoticeRecipients('nos', [], { env: input.env });

  if (recipients.length === 0) {
    console.warn(
      '[vendor-payment-admin-notice] ADMIN_EMAIL_ALLOWLIST resolved zero recipients — no admin notice sent.',
    );
    return;
  }

  const react = React.createElement(VendorPaymentAdminNotice, {
    businessName: input.businessName,
    contactPersonName: input.contactPersonName,
    standOrderRef: input.standOrderRef,
    reviewUrl: input.reviewUrl,
    exception: input.exception ?? null,
    gatewayPaymentId: input.gatewayPaymentId ?? null,
    grossAmountCents: input.grossAmountCents ?? null,
    gatewayName: input.gatewayName ?? null,
  });

  await sendToAllRecipients(recipients, (to) =>
      mailer.send({
        to,
        subject: input.exception ? VENDOR_PAYMENT_EXCEPTION_SUBJECT : VENDOR_PAYMENT_RECEIVED_SUBJECT,
        react,
        from: FORMS_FROM_ADDRESS,
      }),
  );
}
