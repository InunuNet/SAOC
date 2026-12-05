import { getFirestore, type DocumentData } from 'firebase-admin/firestore';

import {
  deriveTicketDisplayStatus,
  type TicketDisplayStatus,
} from '@/lib/admin-ticket-status';
import { initAdmin } from '@/lib/firebase-admin';

interface OrderVerdict {
  gatewayReportedStatus: string | null;
  gateway: string | null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** Orders behind the given tickets that are still `reserved`, keyed by order id. Admin SDK only. */
export async function fetchOrderVerdicts(
  tickets: readonly DocumentData[],
): Promise<Map<string, OrderVerdict>> {
  const orderIds = new Set<string>();
  for (const data of tickets) {
    if (data['status'] === 'reserved' && typeof data['orderId'] === 'string') {
      orderIds.add(data['orderId']);
    }
  }
  const verdicts = new Map<string, OrderVerdict>();
  if (orderIds.size === 0) return verdicts;

  const db = getFirestore(initAdmin());
  const refs = [...orderIds].map((id) => db.collection('orders').doc(id));
  const docs = await db.getAll(...refs);
  for (const doc of docs) {
    if (!doc.exists) continue;
    verdicts.set(doc.id, {
      gatewayReportedStatus: textOrNull(doc.get('gatewayReportedStatus')),
      gateway: textOrNull(doc.get('gateway')),
    });
  }
  return verdicts;
}

/** The status shown to an admin for one ticket document (see lib/admin-ticket-status.ts). */
export function displayStatusForTicket(
  data: DocumentData,
  verdicts: ReadonlyMap<string, OrderVerdict>,
  nowMs: number,
): TicketDisplayStatus {
  const orderId = typeof data['orderId'] === 'string' ? data['orderId'] : null;
  const verdict = orderId ? verdicts.get(orderId) : undefined;
  const expiresAt = data['expiresAt'] as { toMillis?: () => number } | null | undefined; // Timestamp or absent
  return deriveTicketDisplayStatus(
    {
      status: String(data['status'] ?? ''),
      gatewayReportedStatus: verdict?.gatewayReportedStatus ?? null,
      gateway: verdict?.gateway ?? null,
      expiresAtMs: typeof expiresAt?.toMillis === 'function' ? expiresAt.toMillis() : null,
    },
    nowMs,
  );
}
