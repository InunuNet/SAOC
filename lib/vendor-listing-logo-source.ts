import { getStorage } from 'firebase-admin/storage';

import { initAdmin } from '@/lib/firebase-admin';
import { MARKETING_ASSET_ALLOWED_MIME_TYPES, MARKETING_ASSET_MAX_BYTES } from '@/lib/vendor-marketing-upload';
import { ownedLogoPath, type LogoFile } from '@/lib/vendor-listing';

/**
 * Reads a vendor logo from the default Firebase Storage bucket for the listing copy. Server only.
 * Only that vendor's own `vendor-marketing/<submissionId>/logo.<ext>` is read (ownedLogoPath, the
 * same rule the listing module applies first; checked again here before Storage is touched), only
 * an allowed image type is returned, and nothing larger than the upload cap. A missing object is
 * null, not an error.
 *
 * REFERENCE GOLDEN.
 */
export async function readVendorLogoFromStorage(logoPath: string, submissionId: string): Promise<LogoFile | null> {
  const ownPath = ownedLogoPath(submissionId, logoPath);
  if (!ownPath) return null;
  const file = getStorage(initAdmin()).bucket().file(ownPath);
  const [exists] = await file.exists();
  if (!exists) return null;
  const [metadata] = await file.getMetadata();
  const contentType = typeof metadata.contentType === 'string' ? metadata.contentType : '';
  if (!(MARKETING_ASSET_ALLOWED_MIME_TYPES as readonly string[]).includes(contentType)) return null;
  if (Number(metadata.size) > MARKETING_ASSET_MAX_BYTES) return null;
  const [data] = await file.download();
  return { data, contentType };
}
