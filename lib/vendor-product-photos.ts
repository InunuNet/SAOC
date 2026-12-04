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
