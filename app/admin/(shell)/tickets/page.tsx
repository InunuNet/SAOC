import { getFirestore, type Timestamp } from 'firebase-admin/firestore';

import { CompTicketControl } from '@/components/admin/CompTicketControl';
import type { ReceiptStatus } from '@/components/admin/TicketResendControl';
import { PageHeader, PageShell } from '@/components/admin/PageHeader';
import {
  TicketsTable,
  type TicketRegistrationView,
  type TicketRow,
} from '@/components/admin/TicketsTable';
import { displayStatusForTicket, fetchOrderVerdicts } from '@/lib/admin-ticket-status-server';
import { requireAdminPage, strictCapabilityAllowed } from '@/lib/admin-page-guard';
import { loadActiveTestTicketTypes } from '@/lib/checkin-testing/active-types';
import { getCheckinContext } from '@/lib/checkin-context';
import { buildCompTicketOptions, type CompTicketOption } from '@/lib/comp-ticket-options';
import { paymentRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { requestHostContext } from '@/lib/request-deploy-env';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

// Firestore is read at request time only; see app/admin/(shell)/page.tsx.
export const dynamic = 'force-dynamic';

export default async function AdminTicketsPage() {
  const session = await requireAdminPage('search-buyers');
  // Shown only to someone the void route will accept (strict, no legacy no-roles fallback).
  const canVoid = await strictCapabilityAllowed(session.decodedToken, 'issue-refund');
  // Shown only to someone the resend route will accept (strict, no legacy no-roles fallback).
  const canResend = await strictCapabilityAllowed(session.decodedToken, 'resend-ticket-email');

  // Shown only to someone the comp route will accept (strict, no legacy no-roles fallback).
  const canComp = await strictCapabilityAllowed(session.decodedToken, 'issue-comp');
  const compOptions = canComp ? await loadCompOptions() : [];

  // Each environment lists only its own tickets (split F5, DR1): the filter runs in memory.
  const { env } = await requestHostContext();
  const tickets = await fetchTickets(env, canResend);

  return (
    <PageShell>
      <PageHeader title="Tickets" />
      {canComp && compOptions.length > 0 ? (
        <CompTicketControl showId={NATIONAL_SHOW_ID} options={compOptions} />
      ) : null}
      <TicketsTable tickets={tickets} canVoid={canVoid} canResend={canResend} />
    </PageShell>
  );
}

// The comp control's choices. A failed catalogue or show-window read hides the control; the comp
// route re-reads both, so nothing is issued on a guess.
async function loadCompOptions(): Promise<CompTicketOption[]> {
  try {
    const [types, context] = await Promise.all([
      loadActiveTestTicketTypes(),
      getCheckinContext(new Date()),
    ]);
    const titles = new Map([...types].map(([slug, info]) => [slug, info.title] as const));
    return buildCompTicketOptions(titles, context);
  } catch (error) {
    console.error('[admin/tickets] Comp ticket options unavailable:', error instanceof Error ? error.name : typeof error);
    return [];
  }
}

// The ticket's `registration` map (lib/registration.ts buildRegistrationDoc), or null when the
// ticket has none. Only the fields the admin drawer shows leave the server.
function registrationView(raw: unknown): TicketRegistrationView | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const map = raw as Record<string, unknown>; // written by buildRegistrationDoc; narrowed below
  const text = (key: string) => (typeof map[key] === 'string' ? map[key] : '');
  return {
    attendeeNumber: typeof map['attendeeNumber'] === 'number' ? map['attendeeNumber'] : null,
    mobile: text('mobile'),
    societies: Array.isArray(map['societies']) ? map['societies'].map(String) : null,
    attending: text('attending'),
    judgeAccredited: text('judgeAccredited'),
    judgeOrganisation: text('judgeOrganisation'),
    judgeAvailable: text('judgeAvailable'),
    judgeDate: text('judgeDate'),
    judgeCommunication: text('judgeCommunication'),
    judgeForum: text('judgeForum'),
    dietary: text('dietary'),
    dietaryOther: typeof map['dietaryOther'] === 'string' ? map['dietaryOther'] : null,
  };
}

// Orders that recorded a paymentModeMismatch (valid signature, disagreeing IsTest), keyed by
// order id, as mode/provider/IsTest. The record is only ever written on an unsettled order.
async function fetchMismatchByOrder(): Promise<Map<string, string>> {
  const db = getFirestore(initAdmin());
  const snapshot = await db
    .collection('orders')
    .where('paymentModeMismatch.mode', 'in', ['live', 'sandbox'])
    .get();
  const byOrder = new Map<string, string>();
  for (const doc of snapshot.docs) {
    const mismatch = doc.get('paymentModeMismatch') as
      | { mode: string; provider: string; isTest: string }
      | undefined; // written by lib/payment-mode-mismatch.ts in exactly this shape
    if (mismatch) byOrder.set(doc.id, `${mismatch.mode}/${mismatch.provider}/${mismatch.isTest}`);
  }
  return byOrder;
}

// The last confirmation-email outcome per order (`receiptEmail.status`, written by
// lib/receipt-record.ts), read only for someone who can resend. Only the status leaves the server.
async function fetchReceiptStatusByOrder(orderIds: string[]): Promise<Map<string, ReceiptStatus>> {
  const byOrder = new Map<string, ReceiptStatus>();
  if (orderIds.length === 0) return byOrder;
  const db = getFirestore(initAdmin());
  const refs = [...new Set(orderIds)].map((id) => db.collection('orders').doc(id));
  const snaps = await db.getAll(...refs);
  for (const snap of snaps) {
    const status = snap.get('receiptEmail.status');
    byOrder.set(snap.id, status === 'sent' || status === 'failed' || status === 'timed_out' ? status : null);
  }
  return byOrder;
}

// Newest purchase first, ordered by Firestore: an unordered .get() returns auto-ID order, which
// is how a fresh record ends up buried. The table never re-sorts.
async function fetchTickets(env: DeployEnv, withReceipts: boolean): Promise<TicketRow[]> {
  const db = getFirestore(initAdmin());
  const snapshot = await db.collection('tickets').orderBy('purchasedAt', 'desc').get();
  const mismatchByOrder = await fetchMismatchByOrder();
  const visibleDocs = snapshot.docs.filter((doc) =>
    paymentRecordVisibleIn(env, doc.data()['issuedInTestMode']),
  );
  const receiptByOrder = withReceipts
    ? await fetchReceiptStatusByOrder(
        visibleDocs.flatMap((doc) => (typeof doc.data()['orderId'] === 'string' ? [doc.data()['orderId'] as string] : [])), // narrowed by typeof
      )
    : new Map<string, ReceiptStatus>();
  const verdicts = await fetchOrderVerdicts(visibleDocs.map((doc) => doc.data()));
  const nowMs = Date.now();

  return visibleDocs.map((doc) => {
    const data = doc.data();
    // DocumentData is untyped; purchasedAt is written as a Timestamp or null (lib/orders.ts).
    const purchasedAt = data['purchasedAt'] as Timestamp | null | undefined;
    const voidedAt = data['voidedAt'] as Timestamp | null | undefined; // written by lib/ticket-void.ts
    const display = displayStatusForTicket(data, verdicts, nowMs);
    return {
      id: doc.id,
      bookingRef: data['bookingRef'] as string,
      attendeeName: data['attendeeName'] as string,
      attendeeEmail: data['attendeeEmail'] as string,
      ticketType: data['ticketType'] as string,
      status: data['status'] as string,
      displayState: display.state,
      displayLabel: display.label,
      displayReason: display.reason,
      purchasedAt: purchasedAt ? new Date(purchasedAt.toMillis()).toISOString() : null,
      voidedAt: voidedAt ? new Date(voidedAt.toMillis()).toISOString() : null,
      registration: registrationView(data['registration']),
      paymentModeMismatch:
        typeof data['orderId'] === 'string' ? (mismatchByOrder.get(data['orderId']) ?? null) : null,
      receiptStatus: typeof data['orderId'] === 'string' ? (receiptByOrder.get(data['orderId']) ?? null) : null,
    };
  });
}
