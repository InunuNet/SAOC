import { getFirestore } from 'firebase-admin/firestore';
import type { NextRequest } from 'next/server';

import { getAdminSession } from '@/lib/admin-auth';
import { displayStatusForTicket, fetchOrderVerdicts } from '@/lib/admin-ticket-status-server';
import { adminHasCapability } from '@/lib/admin-capability-gate';
import { formatAdminDateTime } from '@/lib/admin-format';
import { NOT_PAID_STATE, type TicketDisplayStatus } from '@/lib/admin-ticket-status';
import { CSV_BYTE_ORDER_MARK, csvField } from '@/lib/csv-field';
import { paymentRecordVisibleIn } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { hostContextOfHeaders } from '@/lib/request-deploy-env';
import { formatDietary } from '@/lib/registration';

const CSV_HEADER = 'bookingRef,attendeeName,attendeeEmail,ticketType,status,purchasedAt,dietary,mobile,societies,attendeeNumber,attending,judgeAccredited,judgeOrganisation,judgeAvailable,judgeDate,judgeCommunication,judgeForum';
const SOCIETY_SEPARATOR = '; ';

// A dead hold prints its derived label and reason; every other status prints as stored.
function csvStatus(display: TicketDisplayStatus, stored: unknown): string {
  if (display.state !== NOT_PAID_STATE) return String(stored ?? '');
  return display.reason ? `${display.label} (${display.reason})` : display.label;
}

export async function GET(request: NextRequest) {
  const session = await getAdminSession();
  if (!session.ok) {
    const status = session.reason === 'no-session' || session.reason === 'invalid-session' ? 401 : 403;
    return new Response(status === 401 ? 'Unauthorized' : 'Forbidden', {
      status,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  if (!(await adminHasCapability(session.decodedToken, 'export-buyer-data'))) {
    return new Response('Forbidden', { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }

  const db = getFirestore(initAdmin());
  const snapshot = await db.collection('tickets').get();

  // An export never mixes environments (split F5): only this environment's tickets leave.
  const { env } = hostContextOfHeaders(request.headers);
  const visibleDocs = snapshot.docs.filter((doc) =>
    paymentRecordVisibleIn(env, doc.data()['issuedInTestMode']),
  );
  const verdicts = await fetchOrderVerdicts(visibleDocs.map((doc) => doc.data()));
  const nowMs = Date.now();
  const rows = visibleDocs.map((doc) => {
    const data = doc.data();
    const purchasedAt = data['purchasedAt']
      ? formatAdminDateTime(new Date((data['purchasedAt'] as { toMillis(): number }).toMillis()))
      : '';

    // Empty for a ticket with no registration; societies are joined.
    const registration = (data['registration'] ?? {}) as Record<string, unknown>; // buildRegistrationDoc map
    const societies = Array.isArray(registration['societies'])
      ? registration['societies'].map(String).join(SOCIETY_SEPARATOR)
      : '';

    return [
      csvField(String(data['bookingRef'] ?? '')),
      csvField(String(data['attendeeName'] ?? '')),
      csvField(String(data['attendeeEmail'] ?? '')),
      csvField(String(data['ticketType'] ?? '')),
      csvField(csvStatus(displayStatusForTicket(data, verdicts, nowMs), data['status'])),
      csvField(purchasedAt),
      csvField(formatDietary({ dietary: String(registration['dietary'] ?? ''), dietaryOther: typeof registration['dietaryOther'] === 'string' ? registration['dietaryOther'] : null })),
      csvField(String(registration['mobile'] ?? '')),
      csvField(societies),
      csvField(String(registration['attendeeNumber'] ?? '')),
      csvField(String(registration['attending'] ?? '')),
      csvField(String(registration['judgeAccredited'] ?? '')),
      csvField(String(registration['judgeOrganisation'] ?? '')),
      csvField(String(registration['judgeAvailable'] ?? '')),
      csvField(String(registration['judgeDate'] ?? '')),
      csvField(String(registration['judgeCommunication'] ?? '')),
      csvField(String(registration['judgeForum'] ?? '')),
    ].join(',');
  });

  const csv = CSV_BYTE_ORDER_MARK + [CSV_HEADER, ...rows].join('\n');

  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="tickets.csv"',
      'Cache-Control': 'no-store',
    },
  });
}
