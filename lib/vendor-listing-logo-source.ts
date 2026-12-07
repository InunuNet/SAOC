import { getStorage } from 'firebase-admin/storage';

import { initAdmin } from '@/lib/firebase-admin';
import { MARKETING_ASSET_ALLOWED_MIME_TYPES, MARKETING_ASSET_MAX_BYTES } from '@/lib/vendor-marketing-upload';
import type { LogoFile } from '@/lib/vendor-listing';

/**
 * Reads a vendor logo from the default Firebase Storage bucket for the listing copy. Server only.
 * Only a path under vendor-marketing/<id>/logo.<ext> is read, only an allowed image type is
 * returned, and nothing larger than the upload cap. A missing object is null, not an error.
 *
 * REFERENCE GOLDEN.
 */
const LOGO_PATH_PATTERN = /^vendor-marketing\/[A-Za-z0-9_-]+\/logo\.(jpg|png|webp)$/;

export async function readVendorLogoFromStorage(logoPath: string): Promise<LogoFile | null> {
  if (!LOGO_PATH_PATTERN.test(logoPath)) return null;
  const file = getStorage(initAdmin()).bucket().file(logoPath);
  const [exists] = await file.exists();
  if (!exists) return null;
  const [metadata] = await file.getMetadata();
  const contentType = typeof metadata.contentType === 'string' ? metadata.contentType : '';
  if (!(MARKETING_ASSET_ALLOWED_MIME_TYPES as readonly string[]).includes(contentType)) return null;
  if (Number(metadata.size) > MARKETING_ASSET_MAX_BYTES) return null;
  const [data] = await file.download();
  return { data, contentType };
}
