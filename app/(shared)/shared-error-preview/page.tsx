import { connection } from 'next/server';

import { throwUnlessProduction } from '@/lib/dev-error-preview';

// Dev-only: /shared-error-preview shows the host-aware error page of the shared tree (SAOC or
// National Orchid Show by host). 404 in production.
export default async function SharedErrorPreview() {
  await connection();
  return throwUnlessProduction('shared');
}
