import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { recordCompReceiptTimedOut } from '@/lib/comp-receipt-record';
import { sendConfirmationEmail } from '@/lib/confirmation-email';
import type { DeployEnv } from '@/lib/deploy-env';
import { recordReceiptOutcome } from '@/lib/receipt-record';
import { logFailureSafely } from '@/lib/safe-log';
import { buildCompEmailFields, buildOrderEmailFields } from '@/lib/ticket-order-fields';
import {
  buildResendAuditDoc,
  buildSendInput,
  CONFIRMED_TICKET_STATUSES,
  COMP_GATEWAY,
  classifyOrderRealness,
  decideResend,
  resendKeyHash,
  selectEmailFields,
  type ConfirmationSendInput,
  type ResendAuditOutcome,
  type ResendClaimInput,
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

async function loadPositions(
  db: FirebaseFirestore.Firestore,
  orderId: string
): Promise<ResendPosition[]> {
  const tickets = await db.collection(TICKETS_COLLECTION).where('orderId', '==', orderId).get();
  const positions: ResendPosition[] = [];
  for (const doc of tickets.docs) {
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

async function loadOrder(bookingRef: string): ReturnType<ResendDeps['loadOrder']> {
  const db = getFirestore(initAdmin());
  const ticket = await db.collection(TICKETS_COLLECTION).doc(bookingRef).get();
  const orderId = ticket.exists ? (ticket.data()?.['orderId'] as string | undefined) : undefined;
  if (!orderId) return null;
  const orderSnap = await db.collection(ORDERS_COLLECTION).doc(orderId).get();
  if (!orderSnap.exists) return null;
  const data = orderSnap.data() ?? {};
  const positions = await loadPositions(db, orderId);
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
  return { orderId, facts: factsOf(data, positions.length), sendInput: buildSendInput(order, fields) };
}

async function findReplay(input: { orderId: string; key: string }): Promise<ResendAuditOutcome | null> {
  const db = getFirestore(initAdmin());
  const snap = await resendsRef(db, input.orderId).doc(resendKeyHash(input.orderId, input.key)).get();
  if (!snap.exists) return null;
  return (snap.data()?.['outcome'] as ResendAuditOutcome | undefined) ?? null; // written by buildResendAuditDoc
}

/** Re-reads the order inside the transaction and re-decides on the fresh facts; a lost race is `lost`. */
async function claim(input: ResendClaimInput): Promise<{ kind: 'claimed' | 'lost' }> {
  const db = getFirestore(initAdmin());
  const orderRef = db.collection(ORDERS_COLLECTION).doc(input.orderId);
  const auditRef = resendsRef(db, input.orderId).doc(resendKeyHash(input.orderId, input.key));
  return db.runTransaction(async (tx) => {
    const [order, existing] = await Promise.all([tx.get(orderRef), tx.get(auditRef)]);
    if (!order.exists || existing.exists) return { kind: 'lost' as const };
    const decision = decideResend({
      facts: factsOf(order.data() ?? {}, input.ticketCount),
      env: input.env,
      nowMs: input.nowMs,
      confirmSent: input.confirmSent,
      replay: null,
    });
    if (decision.kind !== 'send') return { kind: 'lost' as const };
    const meta = (order.data()?.['resendMeta'] as { claimCount?: number } | undefined) ?? {};
    tx.set(
      auditRef,
      buildResendAuditDoc({
        key: input.key,
        actor: input.actor,
        env: input.env,
        nowMs: input.nowMs,
        recipientMasked: input.recipientMasked,
        ticketCount: input.ticketCount,
        confirmedResend: input.confirmSent,
        outcome: 'claimed',
      })
    );
    tx.update(orderRef, {
      resendMeta: { claimCount: (meta.claimCount ?? 0) + 1, lastClaimAtMs: input.nowMs },
    });
    return { kind: 'claimed' as const };
  });
}

/** Best effort: records the outcome on the audit document and on the order's receiptEmail. */
async function finish(input: ResendFinishInput): Promise<void> {
  const db = getFirestore(initAdmin());
  try {
    await resendsRef(db, input.orderId)
      .doc(resendKeyHash(input.orderId, input.key))
      .update({ outcome: input.outcome, errorType: input.errorType });
  } catch (error) {
    logFailureSafely('[ticket-resend] could not record the resend outcome', error);
  }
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
