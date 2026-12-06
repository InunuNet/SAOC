import { connection } from 'next/server';

import { throwUnlessProduction } from '@/lib/dev-error-preview';

// Dev-only: /national-show/dev-error-preview shows the National Orchid Show error page. 404 in
// production.
export default async function NosErrorPreview() {
  await connection();
  return throwUnlessProduction('nos');
}
