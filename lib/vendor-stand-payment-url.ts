import type { MailOrigins } from '@/lib/mail-origins';

/**
 * The tokenised link a vendor follows to pay for their stand. Shared by the review (approve) and
 * resend-payment-link actions so the two mails cannot carry different link shapes. The origin is
 * required (split F5): the NOS origin of the environment that sends the mail.
 */
export function buildVendorStandPaymentUrl(token: string, origins: MailOrigins): string {
  return `${origins.nos}/vendors/payment?token=${encodeURIComponent(token)}`;
}
