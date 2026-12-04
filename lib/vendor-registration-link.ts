/**
 * The `?name=&code=` convenience link a vendor follows to the gated registration form. Shared by
 * the approve action (applications/[id]/review) and the admin reissue-code action so the two
 * emails can never carry different link shapes. `nosOrigin` is the NOS origin of the environment
 * that sends the email (requestOrigins(request).nos), so a beta approval links to beta.
 */
export function buildVendorRegistrationLink(
  businessName: unknown,
  codeId: string,
  nosOrigin: string,
): string {
  return `${nosOrigin}/vendors/register?name=${encodeURIComponent(String(businessName ?? ''))}&code=${codeId}`;
}
