import { NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, type AdminAuthResult } from '@/lib/admin-auth';
import { readAdminJsonObject, invalidAdminBodyResponse } from '@/lib/admin-json-body';
import { strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { isStoredEnv } from '@/lib/checkin-testing/env';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { deployEnvForHeaders } from '@/lib/checkin-testing/request';
import { isCheckinTestingOn, planCheckinTestingChange } from '@/lib/checkin-testing/switch';
import { writeCheckinTestingChange } from '@/lib/checkin-testing/write';
import { initAdmin } from '@/lib/firebase-admin';

/**
 * GET/POST /api/admin/checkin-testing -- the check-in testing switch (offline-door-checkin
 * spec T2, door plan F2). Owner only: capability `manage-checkin-testing`, which neither manager
 * nor door-staff holds, checked strictly (no legacy no-roles fallback) after getAdminSession().
 * The environment is the request host's, never a body field. POST writes `checkinTesting/{env}`
 * and an append-only `checkinTestingLog` record in one transaction.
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
  if (!(await strictCapabilityAllowed(session.decodedToken, 'manage-checkin-testing'))) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) };
  }
  return { ok: true, session };
}

function isoOrNull(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

export async function GET(request: Request): Promise<NextResponse> {
  const gate = await checkGate();
  if (!gate.ok) return gate.response;

  const env = deployEnvForHeaders(request.headers);
  if (!isStoredEnv(env)) {
    return NextResponse.json({ env, on: false, startedAt: null, endsAt: null });
  }
  const now = new Date();
  const state = await getCheckinTestingState(env, now, undefined, { fresh: true });
  const on = isCheckinTestingOn(state, now);
  return NextResponse.json({
    env,
    on,
    startedAt: on ? isoOrNull(state?.startedAt ?? null) : null,
    endsAt: on ? isoOrNull(state?.endsAt ?? null) : null,
  });
}

export async function POST(request: Request): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const gate = await checkGate();
  if (!gate.ok) return gate.response;

  const parsed = await readAdminJsonObject(request);
  if (!parsed.ok) return invalidAdminBodyResponse();

  const env = deployEnvForHeaders(request.headers);
  // An unknown host cannot be written to: the switch for it would never be readable.
  if (!isStoredEnv(env)) return invalidAdminBodyResponse();
  const { decodedToken } = gate.session;
  const plan = planCheckinTestingChange({
    on: parsed.body.on,
    durationHours: parsed.body.durationHours,
    now: new Date(),
    env,
    actor: { uid: decodedToken.uid, email: decodedToken.email ?? null },
  });
  if (!plan.ok) {
    return NextResponse.json({ error: 'Invalid request body.', code: plan.error }, { status: 400 });
  }

  try {
    await writeCheckinTestingChange(getFirestore(initAdmin()), plan);
  } catch (error) {
    console.error('[admin/checkin-testing] Failed to write the switch:', {
      operation: 'write checkinTesting and log',
      env,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ error: 'Failed to update check-in testing.' }, { status: 500 });
  }

  return NextResponse.json({
    env,
    on: plan.state.on,
    startedAt: isoOrNull(plan.state.startedAt),
    endsAt: isoOrNull(plan.state.endsAt),
  });
}
