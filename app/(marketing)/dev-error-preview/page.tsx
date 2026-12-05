import { connection } from 'next/server';

import { throwUnlessProduction } from '@/lib/dev-error-preview';

// Dev-only: /dev-error-preview shows the SAOC error page. 404 in production.
export default async function SaocErrorPreview() {
  await connection();
  return throwUnlessProduction('saoc');
}
