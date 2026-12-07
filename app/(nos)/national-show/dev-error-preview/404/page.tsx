import { connection } from 'next/server';

import { previewNotFound } from '@/lib/dev-error-preview';

// Preview: /national-show/dev-error-preview/404 shows the real National Orchid Show 404 page.
export default async function NosNotFoundPreview() {
  await connection();
  return previewNotFound();
}
