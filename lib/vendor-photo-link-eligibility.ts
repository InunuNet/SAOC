import { nextPhotoLinkGeneration } from './vendor-photo-link-generation.ts';
import { countOwnedProductPhotoPaths, MAX_PRODUCT_PHOTO_COUNT } from './vendor-product-photos.ts';
import { acceptsMarketingUploads } from './vendor-upload-lock.ts';

/**
 * Whether a photo upload link may be offered or issued for a submission. Shared by the admin
 * review table (button) and the resend-photo-link route so the two cannot disagree. A link is
 * only useful while the upload endpoint will still store a file (acceptsMarketingUploads) and
 * a product-photo slot is still free.
 *
 * vendor-upload-hardening ADR-2: decidePhotoLinkRotation is the one decision the resend route
 * takes inside its transaction.
 */
export type PhotoLinkDecision =
  | { ok: true }
  | { ok: false; reason: 'locked' | 'full' };

export function decidePhotoLink(input: {
  status: unknown;
  approvalSource?: unknown;
  uploadedProductPhotoCount: number;
}): PhotoLinkDecision {
  if (!acceptsMarketingUploads(input.status, input.approvalSource)) return { ok: false, reason: 'locked' };
  if (input.uploadedProductPhotoCount >= MAX_PRODUCT_PHOTO_COUNT) {
    return { ok: false, reason: 'full' };
  }
  return { ok: true };
}

export type PhotoLinkRotation =
  | { ok: true; generation: number }
  | { ok: false; reason: 'locked' | 'full' };

/**
 * For a fresh read of the submission (inside the resend transaction): refuse exactly as
 * decidePhotoLink does (owned photos only, P3), else the generation to write and to mint the new
 * link for. The route writes `{ photoLinkGeneration: generation }` and nothing else.
 */
export function decidePhotoLinkRotation(
  submissionId: string,
  submission: Record<string, unknown>,
): PhotoLinkRotation {
  const decision = decidePhotoLink({
    status: submission.status,
    approvalSource: submission.approvalSource,
    uploadedProductPhotoCount: countOwnedProductPhotoPaths(submissionId, [
      submission.productPhoto1Path,
      submission.productPhoto2Path,
      submission.productPhoto3Path,
    ]),
  });
  if (!decision.ok) return decision;
  return { ok: true, generation: nextPhotoLinkGeneration(submission) };
}
