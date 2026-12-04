import type { MailOrigins } from '@/lib/mail-origins';

/**
 * The `?name=&code=` convenience link a vendor follows to the gated registration form. Shared by
 * the approve action (applications/[id]/review) and the admin reissue-code action so the two
 * emails can never carry different link shapes. The origin is required (split F5): it is the
 * NOS origin of the environment that sends the mail, never a build-time default.
 */
export function buildVendorRegistrationLink(
  businessName: unknown,
  codeId: string,
  origins: MailOrigins,
): string {
  return `${origins.nos}/vendors/register?name=${encodeURIComponent(String(businessName ?? ''))}&code=${codeId}`;
}
