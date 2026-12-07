import type { NextRequest } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { handleNewsletterExport } from '@/lib/newsletter-handler';
import { NEWSLETTER_LIST_FILTERS, type NewsletterListFilter } from '@/lib/newsletter-preferences';
import { listAllSubscribers } from '@/lib/newsletter-store';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { requestOrigins } from '@/lib/request-origins';

// The exported topics column is built by buildSubscribersCsv from each subscriber's stored or
// legacy source-derived topics. Unsubscribe links use the origins of the environment the export
// runs in (the host table in lib/deploy-env.ts, never a raw Host value): the NOS origin for
// nos-footer subscribers, the SAOC origin for everyone else.
const NOS_FOOTER_SOURCE = 'nos-footer';

function unsubscribeOriginFor(request: NextRequest): (source: string) => string {
  const origins = requestOrigins(request);
  return (source) => (source === NOS_FOOTER_SOURCE ? origins.nos : origins.saoc);
}

// `?list=` narrows the export; anything unrecognised is the whole subscribed list. A status filter
// is deliberately not read: a bulletin export must never contain an unsubscribed address.
function listFilterOf(request: NextRequest): NewsletterListFilter {
  const requested = request.nextUrl.searchParams.get('list');
  return NEWSLETTER_LIST_FILTERS.find((list) => list === requested) ?? 'all';
}

export async function GET(request: NextRequest) {
  const { env } = hostContextOfHeaders(request.headers);
  const result = await handleNewsletterExport({
    getSession: getAdminSession,
    // After the session, before any list read: an unknown environment is refused with the
    // handler's own Forbidden answer, so listSubscribers is never called for it.
    hasCapability: async (decodedToken) =>
      env !== 'unknown' && (await adminHasCapability(decodedToken, 'export-buyer-data')),
    origin: unsubscribeOriginFor(request),
    list: listFilterOf(request),
    listSubscribers: () => listAllSubscribers(env),
  });
  return new Response(result.body, { status: result.status, headers: result.headers });
}
