/**
 * REFERENCE GOLDEN for lib/vendor-photo-link-generation.ts (vendor-upload-hardening, ADR-2). The dev
 * may restructure internals; every exported name and signature, and the behaviour pinned by
 * goldens/photo-link-lifetime.test.mjs, must hold.
 *
 * A vendor submission carries `photoLinkGeneration` (absent on every record written before this
 * change, read as 0). Every photo-resume token carries the generation it was minted for (absent in
 * the token = 0). A token is usable only while its generation equals the stored one. The admin
 * "resend photo link" bumps the stored generation inside a transaction and mints the new link for
 * the new generation, so every earlier link (registration email, success screen, earlier resends)
 * stops working at once. Pure, no imports.
 */

export const PHOTO_LINK_GENERATION_FIELD = 'photoLinkGeneration';

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The stored generation: absent/undefined/null is 0 (every pre-change record); a non-negative safe
 * integer is itself; anything else is null, which no token matches (fails closed).
 */
export function storedPhotoLinkGeneration(submission: { photoLinkGeneration?: unknown } | null | undefined): number | null {
  if (!submission) return null;
  const value = submission.photoLinkGeneration;
  if (value === undefined || value === null) return 0;
  return isGeneration(value) ? value : null;
}

/** True only when the token's generation equals the submission's stored generation. */
export function photoLinkIsCurrent(
  tokenGeneration: number,
  submission: { photoLinkGeneration?: unknown } | null | undefined,
): boolean {
  if (!isGeneration(tokenGeneration)) return false;
  const stored = storedPhotoLinkGeneration(submission);
  return stored !== null && stored === tokenGeneration;
}

/** The generation a resend writes: stored + 1 (an unreadable stored value restarts at 1). */
export function nextPhotoLinkGeneration(submission: { photoLinkGeneration?: unknown } | null | undefined): number {
  return (storedPhotoLinkGeneration(submission) ?? 0) + 1;
}
