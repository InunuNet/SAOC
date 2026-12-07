import { connection } from 'next/server';

import { previewNotFound } from '@/lib/dev-error-preview';

// Preview: /dev-error-preview/404 shows the real SAOC 404 page in the site chrome.
export default async function SaocNotFoundPreview() {
  await connection();
  return previewNotFound();
}
