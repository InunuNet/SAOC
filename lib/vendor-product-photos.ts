/**
 * The one rule for vendor product photos (Brad, 4 Dec 2026: "make them optional like the
 * logo"). Photos are optional: 0 to MAX_PRODUCT_PHOTO_COUNT are all acceptable. Every
 * validator, completion line and admin count shares these names so client and server cannot
 * disagree. Pure, no imports.
 */

export const MIN_PRODUCT_PHOTO_COUNT = 0;
export const MAX_PRODUCT_PHOTO_COUNT = 3;

export function isAcceptableProductPhotoCount(count: number): boolean {
  return (
    Number.isInteger(count) &&
    count >= MIN_PRODUCT_PHOTO_COUNT &&
    count <= MAX_PRODUCT_PHOTO_COUNT
  );
}

/** A slot counts only when its path is a non-empty string (same rule the logo uses). */
export function countProductPhotoPaths(paths: readonly unknown[]): number {
  return paths.filter((path) => typeof path === 'string' && path.length > 0).length;
}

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
  const prefix = `vendor-marketing/${submissionId}/product-photo-${slotNumber}.`;
  if (!path.startsWith(prefix)) return null;
  // The legacy name, or a write-once upload revision (vendor-upload-hardening ADR-1 v2).
  const rest = path.slice(prefix.length);
  const extension = OWN_REVISION.test(rest) ? rest.slice(33) : rest;
  return PRODUCT_PHOTO_FILE_EXTENSIONS.includes(extension) ? path : null;
}

/** `<32 lowercase hex>.` at the start of what follows the slot name; the extension follows it. */
const OWN_REVISION = /^[0-9a-f]{32}\./;

/** paths[i] is the Path field of slot i + 1. A slot counts only when it holds the vendor's own object. */
export function countOwnedProductPhotoPaths(submissionId: unknown, paths: readonly unknown[]): number {
  return paths.filter((path, index) => ownedProductPhotoPath(submissionId, index + 1, path) !== null).length;
}
