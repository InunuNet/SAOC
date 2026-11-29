import { revalidateTag } from 'next/cache';
import { NextRequest, NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, hasCapability, type AdminAuthResult } from '@/lib/admin-auth';
import { initAdmin } from '@/lib/firebase-admin';
import {
  isOzowSandboxTestModeEnabled,
  OZOW_SANDBOX_BANNER_CACHE_TAG,
} from '@/lib/ozow-sandbox-test-mode';
import { writeAuditedSettingChange } from '@/lib/payment-settings-audit';
import { OZOW_SANDBOX_MODE } from '@/lib/payments/sandbox-mode';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

/**
 * GET/PUT /api/admin/settings/ozow-sandbox-test-mode -- owner-only Ozow sandbox amount-override
 * toggle (mission ozow-sandbox-toggle F1). Gated on getAdminSession() first, THEN
 * hasCapability(..., 'manage-payment-settings', ...), same call shape as
 * app/api/admin/vendors/route.ts. See contracts/golden/ozow-sandbox-toggle-f1/README.md §4.
 *
 * Mission payment-gateway-settings M1: PUT is an audited write (setting + adminSettingsAudit entry
 * in one transaction). The page moved to /admin/payments; this URL did not.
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

  const enabled = await isOzowSandboxTestModeEnabled();
  return NextResponse.json({ enabled });
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  const gate = await checkGate();
  if (!gate.ok) return gate.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    !('enabled' in body) ||
    typeof (body as { enabled: unknown }).enabled !== 'boolean'
  ) {
    return NextResponse.json({ error: 'Request body must be { enabled: boolean }.' }, { status: 400 });
  }

  const enabled = (body as { enabled: boolean }).enabled;

  // Live: switching the R0.01 override on would be ignored at checkout and misleads the admin, so it
  // is refused. Switching it off stays allowed so a stored `true` can still be cleared.
  if (enabled && !OZOW_SANDBOX_MODE) {
    return NextResponse.json(
      { error: 'The R0.01 amount is not available while payments are live.' },
      { status: 400 },
    );
  }

  let changed: boolean;
  try {
    const { session } = gate;
    const db = getFirestore(initAdmin());
    const result = await writeAuditedSettingChange(db, {
      setting: 'ozowSandboxTestMode',
      next: { enabled },
      actor: { uid: session.decodedToken.uid, email: session.decodedToken.email ?? null },
    });
    changed = result.changed;
  } catch (error) {
    console.error(
      '[admin/settings/ozow-sandbox-test-mode] Failed to write flag:',
      error instanceof Error ? error.name : 'unknown error',
    );
    return NextResponse.json({ error: 'Failed to update Ozow sandbox test mode.' }, { status: 500 });
  }

  // The public banner reads a 60 s cache. This clears it on THIS instance only; another instance
  // can show the old banner for up to 60 s. The write above already saved, so a failure here is
  // logged and never turns the saved toggle into an error response.
  try {
    revalidateTag(OZOW_SANDBOX_BANNER_CACHE_TAG, { expire: 0 });
  } catch (error) {
    console.warn(
      '[admin/settings/ozow-sandbox-test-mode] Banner cache expiry failed:',
      error instanceof Error ? error.name : 'unknown error',
    );
  }
  return NextResponse.json({ enabled, changed });
}
