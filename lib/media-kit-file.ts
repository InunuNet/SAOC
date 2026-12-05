// lib/media-kit-file.ts
// Media kit downloads live in private/media-kit (outside public/, so nothing serves them
// statically) and leave only through the admin-gated route app/api/admin/media-kit/[...path].
// This module maps the URL segments to one file under that root, or refuses; pure, no I/O.

import path from 'node:path';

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

export function mediaKitContentType(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}
