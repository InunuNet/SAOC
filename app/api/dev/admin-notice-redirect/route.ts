import { NextResponse } from 'next/server';

import { isAdminNoticeRedirectActive } from '@/lib/admin-recipients';
import { isHostedRuntime } from '@/lib/fixture-route-guard';

export const dynamic = 'force-dynamic';

/**
 * Local-only probe for the launch E2E preflight: is ADMIN_NOTICE_TEST_REDIRECT set to a valid
 * address on this server? Answers 404 on the hosted runtime, and never returns the address.
 */
export function GET(): NextResponse {
  if (isHostedRuntime()) return new NextResponse(null, { status: 404 });
  return NextResponse.json({ active: isAdminNoticeRedirectActive() });
}
