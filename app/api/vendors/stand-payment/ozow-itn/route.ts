import { NextRequest, NextResponse } from 'next/server';

import { POST as handleNotification } from '@/lib/vendor-stand-payment-notification';

/** The provider this route names; the key mode is decided inside the handler (F4). */
const NOTIFY_PROVIDER_ID = 'ozow';

/**
 * Ozow's stand-payment notification route (mission vendor-gated-registration-flow, M3/F31) --
 * a NEW, dedicated route, never PayFast's path. Calls the same shared handler PayFast's route
 * calls, naming exactly one provider, never PayFast's. See
 * contracts/golden/vendor-gated-registration-flow-m3/README.md "Settlement".
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  return handleNotification(NOTIFY_PROVIDER_ID, request);
}
