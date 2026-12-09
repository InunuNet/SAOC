/**
 * The one rule for "may this submission still take marketing uploads (logo, product photos)".
 * Once the committee has decided (approved or rejected) the public upload endpoint stops
 * replacing files, so nothing that offers an upload (admin button, resend route, photo-resume
 * page) may offer one either. Pure, no imports, so contract checks load it directly.
 *
 * Round 1 F2: a registration is auto-approved when it is submitted, with no committee decision.
 * Until the round 1 upload flow replaces this one (F6/F8), an auto-approved submission keeps
 * taking uploads exactly as a 'submitted' one did. Only an admin approval, or a rejection, locks.
 */

export const AUTOMATIC_APPROVAL_SOURCE = 'automatic-on-submit';

export function isUploadLockedStatus(status: unknown, approvalSource?: unknown): boolean {
  if (status === 'approved') return approvalSource !== AUTOMATIC_APPROVAL_SOURCE;
  return status === 'rejected';
}

export function acceptsMarketingUploads(status: unknown, approvalSource?: unknown): boolean {
  return !isUploadLockedStatus(status, approvalSource);
}
