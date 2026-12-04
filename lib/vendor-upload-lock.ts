/**
 * The one rule for "may this submission still take marketing uploads (logo, product photos)".
 * Once the committee has decided (approved or rejected) the public upload endpoint stops
 * replacing files, so nothing that offers an upload (admin button, resend route, photo-resume
 * page) may offer one either. Pure, no imports, so contract checks load it directly.
 */

export function isUploadLockedStatus(status: unknown): boolean {
  return status === 'approved' || status === 'rejected';
}

export function acceptsMarketingUploads(status: unknown): boolean {
  return !isUploadLockedStatus(status);
}
