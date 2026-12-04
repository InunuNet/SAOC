import { acceptsMarketingUploads } from './vendor-upload-lock.ts';
import { MAX_PRODUCT_PHOTO_COUNT } from './vendor-product-photos.ts';

/**
 * Whether a photo upload link may be offered or issued for a submission. Shared by the admin
 * review table (button) and the resend-photo-link route so the two cannot disagree. A link is
 * only useful while the upload endpoint will still store a file (acceptsMarketingUploads) and
 * a product-photo slot is still free.
 */
export type PhotoLinkDecision =
  | { ok: true }
  | { ok: false; reason: 'locked' | 'full' };

export function decidePhotoLink(input: {
  status: unknown;
  uploadedProductPhotoCount: number;
}): PhotoLinkDecision {
  if (!acceptsMarketingUploads(input.status)) return { ok: false, reason: 'locked' };
  if (input.uploadedProductPhotoCount >= MAX_PRODUCT_PHOTO_COUNT) {
    return { ok: false, reason: 'full' };
  }
  return { ok: true };
}
