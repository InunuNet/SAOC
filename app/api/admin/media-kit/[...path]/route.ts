import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { mediaKitContentType, resolveMediaKitFileOnDisk } from '@/lib/media-kit-file';

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0' };

function refuse(status: 401 | 403 | 404): Response {
  const body = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found' }[status];
  return new Response(body, { status, headers: NO_STORE });
}

// Media kit files are for verified admins only (the same decision as the /media-kit pages), so a
// link copied out of the page is useless to anyone without an admin session.
export async function GET(_request: Request, context: { params: Promise<{ path: string[] }> }) {
  const session = await getAdminSession();
  if (!session.ok) {
    return refuse(session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403);
  }

  // Read-only, but still no-roles must mean no access. There is no media-kit capability, so it
  // uses view-admin-dashboard (manager and owner), the same decision as the /media-kit pages.
  if (!(await adminHasCapability(session.decodedToken, 'view-admin-dashboard'))) return refuse(403);

  const { path: segments } = await context.params;
  const file = await resolveMediaKitFileOnDisk(segments);
  if (!file) return refuse(404);

  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return refuse(404);

  const stream = Readable.toWeb(createReadStream(file)) as ReadableStream; // node:stream web type differs from the DOM lib's
  return new Response(stream, {
    headers: {
      ...NO_STORE,
      'Content-Type': mediaKitContentType(file),
      'Content-Length': String(info.size),
      'Content-Disposition': `inline; filename="${path.basename(file)}"`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
