/**
 * Round 2 BUG 10 -- the review routes answered `success: true` even when the vendor's approval
 * email never went out. The notice below is merged into the success response (`emailSent` is always present) so the admin
 * screen can show it on false. Wording adapts the reissue-code route's existing admin message
 * ("The code was reissued, but the email to the vendor could not be sent. ...").
 */
export const APPROVAL_EMAIL_FAILED_MESSAGE =
  'The vendor was approved, but the email to them could not be sent. Please contact them yourself.';

export function approvalEmailNotice(
  delivered: boolean,
): { emailSent: boolean; emailError?: string } {
  return delivered
    ? { emailSent: true }
    : { emailSent: false, emailError: APPROVAL_EMAIL_FAILED_MESSAGE };
}
