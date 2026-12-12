import { getSecret } from '@/lib/secrets';
import { draftMode } from 'next/headers';
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';

import { draftRedirectTarget, isDraftAuthorised } from '@/lib/sanity-secret-auth';

export async function GET(request: NextRequest) {
  const secret = request.nextUrl.searchParams.get('secret');
  const expected = getSecret('SANITY_REVALIDATE_SECRET');

  if (!isDraftAuthorised(secret, expected)) {
    return new Response('Invalid secret', { status: 401 });
  }

  const draft = await draftMode();
  draft.enable();

  redirect(draftRedirectTarget(request.nextUrl.searchParams.get('slug')));
}
