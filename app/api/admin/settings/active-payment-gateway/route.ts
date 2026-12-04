import { NextRequest, NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability, type AdminAuthResult } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import { writeAuditedSettingChange } from '@/lib/payment-settings-audit';
import { isValidGatewayId, resolveActiveGateway } from '@/lib/payments/active-gateway';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { currentPaymentMode, requestHostContext } from '@/lib/request-deploy-env';

/**
 * GET/PUT /api/admin/settings/active-payment-gateway -- admin-only active-gateway setting
 * (mission gateway-picker-admin-only F1). Gated on getAdminSession() first, THEN
 * hasCapability(..., 'manage-payment-settings', ...), same shape as
 * app/api/admin/settings/ozow-sandbox-test-mode/route.ts. See
 * contracts/golden/gateway-picker-admin-only-f1/README.md §6.
 *
 * Mission payment-gateway-settings M1: PUT is an audited write (setting + adminSettingsAudit entry
 * in one transaction). The page moved to /admin/payments; this URL did not.
 *
 * live-beta-split F4 (PR27): the mode is never written. GET returns the mode of the request's
 * environment for display; PUT takes { gateway } only, refuses a body carrying `mode` (400, on
 * every host) and, from a live or unknown host, refuses with the existing 'Forbidden' shape.
 * The stored gateway is a sandbox setting: live mode always uses Ozow (resolveGatewayForMode).
 */

type GateResult =
  | { ok: true; session: Extract<AdminAuthResult, { ok: true }> }
  | { ok: false; response: NextResponse };

async function checkGate(): Promise<GateResult> {
  const session = await getAdminSession();
  if (!session.ok) {
    const status = session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403;
    return {
      ok: false,
      response: NextResponse.json({ error: status === 401 ? 'Unauthorized' : 'Forbidden' }, { status }),
    };
  }

  const now = new Date();
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  if (!hasCapability(session.decodedToken, NATIONAL_SHOW_ID, 'manage-payment-settings', { now, lookupShowWindow })) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  }

  return { ok: true, session };
}

export async function GET(): Promise<NextResponse> {
  const gate = await checkGate();
  if (!gate.ok) return gate.response;

  const { env } = await requestHostContext();
  const mode = currentPaymentMode(env);
  // The stored choice is a sandbox setting: it is read only in sandbox mode, never on a live,
  // off or unknown host, which always reports Ozow.
  const gateway = mode === 'sandbox' ? await resolveActiveGateway() : 'ozow';
  return NextResponse.json({ gateway, mode });
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const gate = await checkGate();
  if (!gate.ok) return gate.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  // Exactly one own key, `gateway`: a body that names anything else (a mode, say) is refused
  // on every host with nothing written.
  const keys = typeof body === 'object' && body !== null && !Array.isArray(body)
    ? Object.keys(body)
    : [];
  if (keys.length !== 1 || keys[0] !== 'gateway') {
    return NextResponse.json(
      { error: "Request body must be { gateway: 'ozow' | 'payfast' }." },
      { status: 400 },
    );
  }

  // The stored gateway is a sandbox setting: only a beta or local host may change it.
  const { env } = await requestHostContext();
  if (currentPaymentMode(env) !== 'sandbox') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const gateway =
    typeof body === 'object' && body !== null && 'gateway' in body
      ? (body as { gateway: unknown }).gateway
      : undefined;

  if (!isValidGatewayId(gateway)) {
    return NextResponse.json(
      { error: "Request body must be { gateway: 'ozow' | 'payfast' }." },
      { status: 400 },
    );
  }

  try {
    const { session } = gate;
    const db = getFirestore(initAdmin());
    const result = await writeAuditedSettingChange(db, {
      setting: 'activePaymentGateway',
      next: { gateway },
      actor: { uid: session.decodedToken.uid, email: session.decodedToken.email ?? null },
    });
    return NextResponse.json({ gateway, mode: 'sandbox', changed: result.changed });
  } catch (error) {
    console.error(
      '[admin/settings/active-payment-gateway] Failed to write setting:',
      error instanceof Error ? error.name : 'unknown error',
    );
    return NextResponse.json({ error: 'Failed to update active payment gateway.' }, { status: 500 });
  }
}
