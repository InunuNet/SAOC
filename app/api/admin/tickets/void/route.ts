import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { invalidAdminBodyResponse, readAdminJsonObject } from '@/lib/admin-json-body';
import { strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { checkinEnvFor } from '@/lib/deploy-env';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { parseVoidRequest, voidTicketByBookingRef } from '@/lib/ticket-void';

/**
 * Door plan F6 (offline-door-checkin spec Part B6): mark a refunded ticket VOID so the door
 * refuses it. Refunds stay manual in the payment provider's portal; this route never calls a
 * provider, never changes `status`, the order or any total (lib/ticket-void.ts).
 *
 * Order: cross-site guard, session, then the strict `issue-refund` capability (no legacy
 * no-roles fallback, the same strictness as the comp route), then the body. A door-staff
 * session holds no `issue-refund`, so it is refused 403 before anything is read.
 *
 * Idempotent: a second void of the same ticket answers 200 with `alreadyVoided: true` and
 * writes nothing. A reference that does not exist, or belongs to another show, answers the
 * door's own not-found answer (404 'Ticket not found').
 */

const TICKET_NOT_FOUND = 'Ticket not found'; // same answer as lib/checkin.ts REFUSALS['not-found']

export async function POST(request: Request): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const session = await getAdminSession();
  if (!session.ok) {
    const status = session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403;
    return NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status });
  }
  if (!(await strictCapabilityAllowed(session.decodedToken, 'issue-refund'))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const parsedBody = await readAdminJsonObject(request);
  if (!parsedBody.ok) {
    console.error('[admin/tickets/void] Failed to parse request body:', parsedBody.reason);
    return invalidAdminBodyResponse();
  }
  const parsed = parseVoidRequest(parsedBody.body);
  if (!parsed.ok) return invalidAdminBodyResponse();

  const actor = { uid: session.decodedToken.uid, email: session.decodedToken.email ?? null };
  try {
    const result = await voidTicketByBookingRef(parsed.request, actor, new Date(), checkinEnvFor(hostContextOfHeaders(request.headers).env));
    if (!result.ok) {
      if (result.code === 'not-found') {
        return NextResponse.json({ error: TICKET_NOT_FOUND }, { status: 404 });
      }
      // WORDING GAP (spec B9 G11): no approved sentence for "this ticket was never paid for",
      // so the answer carries only a code; the admin action shows the shipped generic error.
      return NextResponse.json({ code: result.code }, { status: 409 });
    }
    return NextResponse.json({ success: true, bookingRef: result.bookingRef, alreadyVoided: result.alreadyVoided });
  } catch (error) {
    console.error('[admin/tickets/void] Void failed:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'Something went wrong. Please try again.' }, { status: 500 });
  }
}
