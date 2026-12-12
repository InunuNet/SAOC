// Shared checks for the two Sanity-secret routes (/api/revalidate and /api/draft).
// Pure and import-light so the auth decision and the redirect validation are unit-testable
// without the Next runtime. Nothing here logs or returns the secret.

import { constantTimeStringEqual } from '@/lib/recovery-token';
import { safeNextPath } from '@/lib/safe-next-path';

export const REVALIDATE_SECRET_HEADER = 'x-sanity-secret';
export const DRAFT_FALLBACK_PATH = '/';

function secretMatches(provided: string | null, expected: string | undefined): boolean {
  if (!expected || provided === null) return false;
  return constantTimeStringEqual(provided, expected);
}

/**
 * Webhook auth: the secret is accepted only from the `x-sanity-secret` header. A `?secret=`
 * query value is never consulted, because secrets in URLs end up in access logs.
 */
export function isRevalidateAuthorised(
  headers: Pick<Headers, 'get'>,
  expected: string | undefined,
): boolean {
  return secretMatches(headers.get(REVALIDATE_SECRET_HEADER), expected);
}

/**
 * Draft-mode link auth. Sanity's preview opens a plain GET link and cannot set headers, so the
 * query string is the only carrier here; the value is compared in constant time and the route
 * never echoes it into the redirect.
 */
export function isDraftAuthorised(provided: string | null, expected: string | undefined): boolean {
  return secretMatches(provided, expected);
}

/** Same-origin relative path only; anything else (absolute URL, `//host`, backslash) is `/`. */
export function draftRedirectTarget(slug: string | null): string {
  return safeNextPath(slug, DRAFT_FALLBACK_PATH);
}
