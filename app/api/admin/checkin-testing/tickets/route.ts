import { NextResponse } from 'next/server';
import { getFirestore } from 'firebase-admin/firestore';

import { getAdminSession, type AdminAuthResult } from '@/lib/admin-auth';
import { readAdminJsonObject, invalidAdminBodyResponse } from '@/lib/admin-json-body';
import { strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { refuseCrossSiteAdminRequest } from '@/lib/admin-request-guard';
import { deployEnvForHeaders } from '@/lib/checkin-testing/request';
import {
  issueDoorTestTickets,
  parseIssueRequest,
  type TestTicketTypeInfo,
} from '@/lib/checkin-testing/test-tickets';
import { initAdmin } from '@/lib/firebase-admin';
import { client } from '@/sanity/lib/client';
import { activeTicketTypesQuery } from '@/sanity/queries';

/**
 * POST /api/admin/checkin-testing/tickets -- issue door-test tickets (offline-door-checkin spec
 * T3, door plan F3). Owner only: capability `manage-checkin-testing`, checked strictly. The
 * environment is the request host's. Each recipient gets one email with a QR of their TEST
 * reference; nothing is written to `tickets`, `orders` or `checkinAttempts`. The daily cap
 * (60 per environment per SAST day) is enforced here, server-side.
 */

interface ActiveTicketType {
  name: string | null;
  slug: string | null;
  requiresDaySelection: boolean | null;
}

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

async function loadActiveTypes(): Promise<Map<string, TestTicketTypeInfo>> {
  if (!client) throw new Error('Sanity client unavailable');
  const rows = await client.fetch<ActiveTicketType[]>(activeTicketTypesQuery);
  const types = new Map<string, TestTicketTypeInfo>();
  for (const row of rows) {
    if (row.slug) {
      types.set(row.slug, {
        title: row.name ?? row.slug,
        requiresDaySelection: row.requiresDaySelection === true,
      });
    }
  }
  return types;
}

export async function POST(request: Request): Promise<NextResponse> {
  const crossSite = refuseCrossSiteAdminRequest(request);
  if (crossSite) return crossSite;

  const gate = await checkGate();
  if (!gate.ok) return gate.response;

  const parsedBody = await readAdminJsonObject(request);
  if (!parsedBody.ok) return invalidAdminBodyResponse();

  let types: Map<string, TestTicketTypeInfo>;
  try {
    types = await loadActiveTypes();
  } catch (error) {
    console.error('[admin/checkin-testing/tickets] ticket types unavailable:', {
      operation: 'load active ticket types',
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ code: 'ticket-types-unavailable' }, { status: 503 });
  }

  const parsed = parseIssueRequest(parsedBody.body, types);
  if (!parsed.ok) {
    return NextResponse.json({ error: 'Invalid request body.', code: parsed.error }, { status: 400 });
  }

  const env = deployEnvForHeaders(request.headers);
  try {
    const result = await issueDoorTestTickets(
      parsed.request,
      { env, issuedByUid: gate.session.decodedToken.uid, now: new Date() },
      { db: getFirestore(initAdmin()) },
    );
    if (result.status === 429) {
      return NextResponse.json(
        { error: 'Too many attempts. Please try again later.', issuedToday: result.issuedToday, cap: result.cap },
        { status: 429 },
      );
    }
    return NextResponse.json({ env, batchId: result.batchId, tickets: result.tickets }, { status: 201 });
  } catch (error) {
    console.error('[admin/checkin-testing/tickets] Failed to issue:', {
      operation: 'issue door-test tickets',
      env,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    return NextResponse.json({ code: 'issue-failed' }, { status: 500 });
  }
}
