// REFERENCE GOLDEN: append to lib/vendor-product-photos.ts (keep that file import-free and pure).
// Pinned by goldens/owned-photo-paths.json.

const SAFE_SUBMISSION_ID = /^[A-Za-z0-9_-]+$/;
const PRODUCT_PHOTO_FILE_EXTENSIONS: readonly string[] = ['jpg', 'png', 'webp'];

/**
 * The vendor's OWN path for product photo slot `slotNumber` (1..3), or null. The only accepted shape is
 * exactly `vendor-marketing/<submissionId>/product-photo-<slotNumber>.<jpg|png|webp>` (what
 * lib/vendor-marketing-upload.ts plans), compared as whole strings.
 */
export function ownedProductPhotoPath(submissionId: unknown, slotNumber: number, path: unknown): string | null {
  if (typeof submissionId !== 'string' || !SAFE_SUBMISSION_ID.test(submissionId)) return null;
  if (typeof path !== 'string') return null;
  for (const extension of PRODUCT_PHOTO_FILE_EXTENSIONS) {
    if (path === `vendor-marketing/${submissionId}/product-photo-${slotNumber}.${extension}`) return path;
  }
  return null;
}

/** paths[i] is the Path field of slot i + 1. A slot counts only when it holds the vendor's own object. */
export function countOwnedProductPhotoPaths(submissionId: unknown, paths: readonly unknown[]): number {
  return paths.filter((path, index) => ownedProductPhotoPath(submissionId, index + 1, path) !== null).length;
}
