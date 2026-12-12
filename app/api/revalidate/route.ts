import { getSecret } from '@/lib/secrets';
import { revalidateTag } from 'next/cache';
import type { NextRequest } from 'next/server';

import { isRevalidateAuthorised } from '@/lib/sanity-secret-auth';

export async function POST(request: NextRequest) {
  const expected = getSecret('SANITY_REVALIDATE_SECRET');

  if (!isRevalidateAuthorised(request.headers, expected)) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid secret' }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    });
  }

  let body: { _type?: string } = {};
  try {
    body = (await request.json()) as { _type?: string };
  } catch {
    // Empty / non-JSON body is allowed — fall back to global revalidation.
  }

  revalidateTag('sanity', 'max');
  if (body._type) {
    revalidateTag(body._type, 'max');
  }

  return new Response(JSON.stringify({ ok: true, revalidated: true, type: body._type ?? null }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
