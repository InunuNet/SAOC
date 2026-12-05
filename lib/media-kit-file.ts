// lib/media-kit-file.ts
// Media kit downloads live in private/media-kit (outside public/, so nothing serves them
// statically) and leave only through the admin-gated route app/api/admin/media-kit/[...path].
// resolveMediaKitFile maps URL segments to one lexical path under that root (pure, no I/O);
// resolveMediaKitFileOnDisk then follows symlinks so a link inside the kit cannot leave it.

import { realpath } from 'node:fs/promises';
import path from 'node:path';

const MISSING_PATH_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

export const MEDIA_KIT_ROOT = path.join(process.cwd(), 'private', 'media-kit');

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
};

/** The file under MEDIA_KIT_ROOT for these URL segments, or null for anything unsafe or unknown. */
export function resolveMediaKitFile(segments: readonly string[], root = MEDIA_KIT_ROOT): string | null {
  if (segments.length === 0) return null;
  for (const segment of segments) {
    // Reject rather than fix: traversal, hidden files, separators and NUL never reach the disk.
    if (segment === '' || segment.startsWith('.') || /[\\/\0]/.test(segment)) return null;
  }
  const resolved = path.resolve(root, ...segments);
  if (!resolved.startsWith(root + path.sep)) return null;
  return Object.hasOwn(CONTENT_TYPES, path.extname(resolved).toLowerCase()) ? resolved : null;
}

/** True when `target` is strictly inside `root`; separator-safe via path.relative. */
function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(relative); // a different Windows drive yields an absolute relative path
}

/**
 * Like resolveMediaKitFile, but resolves symlinks on both the kit root and the file and requires
 * the real file to stay inside the real root. Null for anything unsafe, outside, or missing.
 */
export async function resolveMediaKitFileOnDisk(
  segments: readonly string[],
  root = MEDIA_KIT_ROOT,
): Promise<string | null> {
  const lexical = resolveMediaKitFile(segments, root);
  if (!lexical) return null;
  try {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(lexical)]);
    return isStrictlyInside(realRoot, realFile) ? realFile : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code; // realpath rejects with errno errors only
    if (code && MISSING_PATH_CODES.has(code)) return null;
    throw error;
  }
}

export function mediaKitContentType(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}
