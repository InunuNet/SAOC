import { NextResponse } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { invalidAdminBodyResponse, readAdminJsonObject } from '@/lib/admin-json-body';
import { strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { builtInErrorLabel } from '@/lib/safe-log';
import { parseResendRequest, runResend } from '@/lib/ticket-resend';
import { resendStoreDeps } from '@/lib/ticket-resend-store';

/**
 * Admin Resend ticket email (post-golive-fixes-dec5 F12): sends an order's original confirmation
 * email and PDFs again, to the buyer address stored on the order and nowhere else. The body is
 * exactly { bookingRef, idempotencyKey, confirmSent? }; a recipient in it is a 400.
 *
 * Order: cross-site guard, session, the strict `resend-ticket-email` capability (no legacy
 * no-roles fallback), then the body. The environment comes from the request host, never the body:
 * a real order is resent from live only, a test order from beta or local only. Answers carry
 * codes only, never an error message or an address. See docs/ticket-resend.md.
 */

export async function POST(request: Request): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const session = await getAdminSession();
  if (!session.ok) {
    const status = session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403;
    return NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status });
  }
  if (!(await strictCapabilityAllowed(session.decodedToken, 'resend-ticket-email'))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const parsedBody = await readAdminJsonObject(request);
  if (!parsedBody.ok) {
    console.error('[admin/tickets/resend] Failed to parse request body:', parsedBody.reason);
    return invalidAdminBodyResponse();
  }
  const parsed = parseResendRequest(parsedBody.body);
  if (!parsed.ok) return invalidAdminBodyResponse();

  const env = hostContextOfHeaders(request.headers).env;
  const actor = { uid: session.decodedToken.uid, email: session.decodedToken.email ?? null };
  try {
    const result = await runResend(
      { ...parsed.request, env, nowMs: Date.now(), actor },
      resendStoreDeps()
    );
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    console.error('[admin/tickets/resend] Resend failed:', builtInErrorLabel(error));
    return NextResponse.json({ code: 'resend-failed' }, { status: 500 });
  }
}
