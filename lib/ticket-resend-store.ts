import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { recordCompReceiptTimedOut } from '@/lib/comp-receipt-record';
import { sendConfirmationEmail } from '@/lib/confirmation-email';
import type { DeployEnv } from '@/lib/deploy-env';
import { recordReceiptOutcome } from '@/lib/receipt-record';
import { logFailureLabelled } from '@/lib/safe-log';
import { buildCompEmailFields, buildOrderEmailFields } from '@/lib/ticket-order-fields';
import {
  buildResendAuditDoc,
  buildSendInput,
  CONFIRMED_TICKET_STATUSES,
  COMP_GATEWAY,
  classifyOrderRealness,
  judgeClaim,
  resendFingerprint,
  resendKeyHash,
  selectEmailFields,
  type ClaimVerdict,
  type ConfirmationSendInput,
  type ResendAuditOutcome,
  type ResendClaimInput,
  type FreshOrderRead,
  type ResendDeps,
  type ResendFacts,
  type ResendFinishInput,
  type ResendOrder,
  type ResendPosition,
} from '@/lib/ticket-resend';

/**
 * Firestore side of the ticket resend (lib/ticket-resend.ts holds the decisions). Reads the order
 * and its confirmed tickets, claims a resend in one transaction (audit document at
 * orders/{id}/resends/{keyHash} plus orders/{id}.resendMeta) and records the outcome. Writes
 * only receiptEmail, resendMeta and the audit subcollection: never status, amount or gateway.
 */

const ORDERS_COLLECTION = 'orders';
const TICKETS_COLLECTION = 'tickets';
const RESENDS_SUBCOLLECTION = 'resends';

type OrderData = FirebaseFirestore.DocumentData;

function resendsRef(db: FirebaseFirestore.Firestore, orderId: string) {
  return db.collection(ORDERS_COLLECTION).doc(orderId).collection(RESENDS_SUBCOLLECTION);
}

function factsOf(data: OrderData, ticketCount: number): ResendFacts {
  const meta = data['resendMeta'] as { claimCount?: number; lastClaimAtMs?: number } | undefined; // written by claimResend below
  return {
    status: String(data['status'] ?? ''),
    realness: classifyOrderRealness(data),
    buyerEmail: String(data['buyerEmail'] ?? ''),
    receiptStatus: (data['receiptEmail']?.status as string | undefined) ?? null, // written by recordReceiptOutcome
    ticketCount,
    claimCount: meta?.claimCount ?? 0,
    lastClaimAtMs: meta?.lastClaimAtMs ?? null,
  };
}

function positionsOf(docs: FirebaseFirestore.QueryDocumentSnapshot[]): ResendPosition[] {
  const positions: ResendPosition[] = [];
  for (const doc of docs) {
    const t = doc.data();
    if (!CONFIRMED_TICKET_STATUSES.has(t['status'])) continue;
    positions.push({
      bookingRef: (t['bookingRef'] as string | undefined) ?? doc.id,
      attendeeName: (t['attendeeName'] as string | undefined) ?? '',
      ticketType: t['ticketType'] as string,
      chosenDay: (t['chosenDay'] as string | null | undefined) ?? null,
    });
  }
  return positions;
}

function ticketsOfOrder(db: FirebaseFirestore.Firestore, orderId: string) {
  return db.collection(TICKETS_COLLECTION).where('orderId', '==', orderId);
}

/** The order, facts, fingerprint and email input built from one read of the order and its tickets. */
function freshOf(orderId: string, data: OrderData, positions: ResendPosition[]): FreshOrderRead {
  const order: ResendOrder = {
    orderId,
    complimentary: data['gateway'] === COMP_GATEWAY,
    reference: String(data['m_payment_id'] ?? ''),
    amount: Number(data['amount'] ?? 0),
    buyerEmail: String(data['buyerEmail'] ?? ''),
    buyerName: String(data['buyerName'] ?? ''),
    recoveryToken: (data['recoveryToken'] as string | null | undefined) ?? null,
    positions,
  };
  const fields = selectEmailFields(order, { comp: buildCompEmailFields, paid: buildOrderEmailFields });
  return {
    facts: factsOf(data, positions.length),
    fingerprint: resendFingerprint(order.buyerEmail, positions.map((p) => p.bookingRef)),
    sendInput: buildSendInput(order, fields),
  };
}

async function loadOrder(bookingRef: string): ReturnType<ResendDeps['loadOrder']> {
  const db = getFirestore(initAdmin());
  const ticket = await db.collection(TICKETS_COLLECTION).doc(bookingRef).get();
  const orderId = ticket.exists ? (ticket.data()?.['orderId'] as string | undefined) : undefined;
  if (!orderId) return null;
  const orderSnap = await db.collection(ORDERS_COLLECTION).doc(orderId).get();
  if (!orderSnap.exists) return null;
  const tickets = await ticketsOfOrder(db, orderId).get();
  const fresh = freshOf(orderId, orderSnap.data() ?? {}, positionsOf(tickets.docs));
  return { orderId, facts: fresh.facts, sendInput: fresh.sendInput };
}

async function findReplay(input: { orderId: string; key: string }): Promise<ResendAuditOutcome | null> {
  const db = getFirestore(initAdmin());
  const snap = await resendsRef(db, input.orderId).doc(resendKeyHash(input.orderId, input.key)).get();
  if (!snap.exists) return null;
  return (snap.data()?.['outcome'] as ResendAuditOutcome | undefined) ?? null; // written by buildResendAuditDoc
}

/**
 * Re-reads the order and its confirmed tickets inside the transaction and judges on that read: the
 * claim returns the address, tickets and count the email is built from. A differing fingerprint
 * (the admin confirmed another address or ticket set) is `changed`; a lost race is `lost`.
 */
export async function claimWithDb(
  db: FirebaseFirestore.Firestore,
  input: ResendClaimInput
): Promise<ClaimVerdict> {
  const orderRef = db.collection(ORDERS_COLLECTION).doc(input.orderId);
  const auditRef = resendsRef(db, input.orderId).doc(resendKeyHash(input.orderId, input.key));
  return db.runTransaction(async (tx) => {
    const [order, existing, tickets] = await Promise.all([
      tx.get(orderRef),
      tx.get(auditRef),
      tx.get(ticketsOfOrder(db, input.orderId)),
    ]);
    if (!order.exists || existing.exists) return { kind: 'lost' as const };
    const data = order.data() ?? {};
    const verdict = judgeClaim(freshOf(input.orderId, data, positionsOf(tickets.docs)), input);
    if (verdict.kind !== 'claimed') return verdict;
    const meta = (data['resendMeta'] as { claimCount?: number } | undefined) ?? {};
    tx.set(
      auditRef,
      buildResendAuditDoc({
        key: input.key,
        actor: input.actor,
        env: input.env,
        nowMs: input.nowMs,
        recipientMasked: verdict.recipientMasked,
        ticketCount: verdict.ticketCount,
        confirmedResend: input.confirmSent,
        outcome: 'claimed',
      })
    );
    tx.update(orderRef, {
      resendMeta: { claimCount: (meta.claimCount ?? 0) + 1, lastClaimAtMs: input.nowMs },
    });
    return verdict;
  });
}

function claim(input: ResendClaimInput): Promise<ClaimVerdict> {
  return claimWithDb(getFirestore(initAdmin()), input);
}

/** Best effort: writes the outcome on the audit document; a failure logs a built-in label only. */
export async function recordAuditOutcome(
  db: FirebaseFirestore.Firestore,
  input: ResendFinishInput
): Promise<void> {
  try {
    await resendsRef(db, input.orderId)
      .doc(resendKeyHash(input.orderId, input.key))
      .update({ outcome: input.outcome, errorType: input.errorType });
  } catch (error) {
    logFailureLabelled('[ticket-resend] could not record the resend outcome', error);
  }
}

/** Best effort: records the outcome on the audit document and on the order's receiptEmail. */
async function finish(input: ResendFinishInput): Promise<void> {
  await recordAuditOutcome(getFirestore(initAdmin()), input);
  const now = Timestamp.now();
  if (input.outcome === 'timed-out') {
    await recordCompReceiptTimedOut(input.orderId, now);
    return;
  }
  if (input.outcome === 'sent') {
    await recordReceiptOutcome({ orderId: input.orderId, now, failed: false });
    return;
  }
  // errorType is already a built-in label (safeErrorType); rebuilt as an Error so the shared
  // recorder stores the same label and never a message.
  const labelled = new Error();
  labelled.name = input.errorType ?? 'Error';
  await recordReceiptOutcome({ orderId: input.orderId, now, failed: true, error: labelled });
}

/** Goes through lib/confirmation-email, so the beta marker and the beta mail cap apply per env. */
function send(input: ConfirmationSendInput, env: DeployEnv): Promise<void> {
  return sendConfirmationEmail({ ...input, env });
}

export function resendStoreDeps(): ResendDeps {
  return { loadOrder, findReplay, claim, send, finish };
}
