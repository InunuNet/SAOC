import { nosUrl } from '@/lib/site-hosts';

/**
 * The `?name=&code=` convenience link a vendor follows to the gated registration form. Shared by
 * the approve action (applications/[id]/review) and the admin reissue-code action so the two
 * emails can never carry different link shapes.
 */
export function buildVendorRegistrationLink(businessName: unknown, codeId: string): string {
  return nosUrl(`/vendors/register?name=${encodeURIComponent(String(businessName ?? ''))}&code=${codeId}`);
}
