import { NextRequest, NextResponse } from 'next/server';
import { Timestamp } from 'firebase-admin/firestore';

import { peekNotificationReference, verifyNotificationForOrder } from '@/lib/payments';
import type { ProviderFactoryDeps } from '@/lib/payments';
import {
  findReservedOrderByPaymentId,
  markOrderAndPositionPaidByPaymentId,
  markOrderGatewayVerdictByPaymentId,
  markOrderPaymentPendingByPaymentId,
  ORDERS_COLLECTION,
} from '@/lib/orders';
import { deliverConfirmationEmailAfterCommit, sendConfirmationEmail } from '@/lib/confirmation-email';
import { envOfPaymentRecord } from '@/lib/deploy-env';
import { describeDuplicatePayment } from '@/lib/duplicate-payment';
import { loadLateSettlementCapacity } from '@/lib/late-settlement-capacity';
import { flagLateSettlement } from '@/lib/late-settlement-flag';
import { recordPaymentModeMismatch } from '@/lib/payment-mode-mismatch';
import { ReceiptSendTimeoutError, recordReceiptOutcome } from '@/lib/receipt-record';
import { safeErrorType } from '@/lib/safe-log';
import { mailOriginsFor } from '@/lib/mail-origins';
import { loadChosenDays } from '@/lib/ticket-pdf-data';
import { buildOrderEmailFields } from '@/lib/ticket-order-fields';
import { sendTicketSaleAdminNotice } from '@/lib/ticket-sale-admin-notice';

/**
 * Payment notification handler — SECURITY BOUNDARY, FAIL CLOSED.
 *
 * F2 (ozow-payment-provider, M2) — extracted, UNMODIFIED IN BEHAVIOUR, out of
 * app/api/tickets/itn/route.ts's former body so a second gateway (Ozow) can share the exact same
 * eleven-step logic without either gateway's route naming the other's provider. See
 * contracts/golden/ozow-m1-f2/README.md §4-5 for why this is two thin routes calling one helper
 * rather than one route branching on a query param or path segment, and why the PayFast
 * regression claim this refactor makes is behavioural, not byte-identical.
 *
 * The gateway POSTs application/x-www-form-urlencoded on payment completion. Every check below
 * must pass before an order is ever flipped to 'paid'. Any single failure logs which check failed
 * and leaves the order untouched — we still return HTTP 200 so the gateway stops retrying, but a
 * 200 response here never implies the payment was accepted.
 *
 * This route no longer knows which gateway it is talking to beyond the `paymentProvider`
 * instance its caller supplies. Every gateway-specific step (parsing the posted body,
 * authenticating it against the shared secret, resolving and judging the source IP, the
 * out-of-band server-confirm round trip, and the gateway's own status vocabulary) lives behind
 * the PaymentProvider interface (lib/payments/). What stays here is everything that is OURS and
 * cannot move without a behaviour change: the order lookup, the already-settled short circuit,
 * the amount comparison against our own stored figure, the atomic order+position write, and the
 * post-commit confirmation email.
 *
 * The ordering of the steps is load-bearing: verification, then source-IP logging, then
 * reference, then lookup, then the settled short circuit, then the amount match, then (F31, moved
 * ahead of the confirmation) the status mapping and its pending / non-paid branches, then the
 * server confirmation, then the write, then the email. Nothing here may be reordered for
 * tidiness — re-verified by contracts/checks/payment-seam-f2/check-sequence-and-ownership.sh via
 * ITN_PATH_OVERRIDE.
 *
 * Amount-match tolerance below ZAR 0.01 (fixed cents rounding, not a config).
 */
const AMOUNT_MATCH_TOLERANCE_CENTS = 1;

/** 200 for every definitive outcome — the gateway must stop retrying a notification we have
 *  settled, duplicated or deliberately rejected (bad hash, amount mismatch, unknown order). */
function acknowledge(): NextResponse {
  return NextResponse.json({ received: true }, { status: 200 });
}

/** 503 for a transient failure (order lookup threw, gateway status confirmation unreachable or
 *  5xx): the gateway retries a non-2xx, so a paid order is not left reserved by a blip. */
function retryLater(): NextResponse {
  return NextResponse.json({ received: false }, { status: 503 });
}

/**
 * Pure amount-match comparison, extracted from step 7 below so it is testable with zero I/O
 * (see contracts/checks/ozow-sandbox-toggle-f1/check-notification-amount-match-test-mode.mjs).
 *
 * ozow-sandbox-toggle F1 (README §3b) — compares against `lookup.expectedGatewayAmount` when
 * set (an Ozow order created while the sandbox test-mode flag was on, where we ourselves told
 * the gateway to expect a different amount than the real price), falling back to `lookup.amount`
 * for every other order (PayFast, Ozow with the flag off, any order predating this field) —
 * byte-identical to pre-F1 behaviour in every one of those cases.
 */
export function notificationAmountMatches(
  lookup: { amount: number; expectedGatewayAmount?: number | null },
  grossAmountCents: number | null
): boolean {
  const orderAmount = lookup.expectedGatewayAmount ?? lookup.amount;
  const orderAmountCents = Number.isNaN(orderAmount) ? null : Math.round(orderAmount * 100);
  if (grossAmountCents === null || orderAmountCents === null) return false;
  return Math.abs(grossAmountCents - orderAmountCents) < AMOUNT_MATCH_TOLERANCE_CENTS;
}

/** Hard cap on the buyer receipt send, so a hung send cannot hold back the admin notice. */
export const RECEIPT_SEND_CAP_MS = 8000;

/**
 * Bounds the receipt send. On timeout it rejects with ReceiptSendTimeoutError (counted as a failed
 * receipt). The underlying send is NOT aborted or retried: it may still deliver late, and its
 * eventual rejection is swallowed so it cannot become an unhandled rejection.
 */
async function withReceiptSendCap(send: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ReceiptSendTimeoutError()), RECEIPT_SEND_CAP_MS);
  });
  const sending = send();
  sending.catch(() => undefined);
  try {
    await Promise.race([sending, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(
  providerId: string,
  request: NextRequest,
  deps: ProviderFactoryDeps = {}
): Promise<NextResponse> {
  const rawBody = await request.text();

  // live-beta-split F4 (amended 5 Dec) -- the ORDER fixes the mode, so it is read FIRST, by the
  // reference the (still unauthenticated) body claims, before any key name is read. The claim is
  // used for this lookup and nothing else: the signature check below decides whether it is
  // believed. The notify host is irrelevant, and there is no fallback to the other mode's key.
  const claimedReference = peekNotificationReference(providerId, rawBody);
  if (claimedReference === null) {
    console.error('[tickets/itn] Notification rejected before any order was touched', {
      provider: providerId,
      reason: 'missing-reference',
    });
    return acknowledge();
  }

  // 1. Order lookup. The order is the payment source of truth (F2, ticketing-foundation) --
  // look it up by the payment reference, not the position. This read is NOT transactional
  // (optimisation + amount-check only); the authoritative re-read + write happens inside
  // markOrderAndPositionPaidByPaymentId's own transaction below. See that function
  // (lib/orders.ts) for why this is safe under concurrent/duplicate notification delivery.
  let lookup: Awaited<ReturnType<typeof findReservedOrderByPaymentId>>;
  try {
    lookup = await findReservedOrderByPaymentId(claimedReference);
  } catch (error) {
    console.error('[tickets/itn] Order lookup failed -- rejecting notification', {
      provider: providerId,
      reference: claimedReference,
      error: safeErrorType(error),
    });
    return retryLater();
  }

  if (lookup.status === 'not-found') {
    console.error('[tickets/itn] No order found for reference -- rejecting notification', {
      provider: providerId,
      reference: claimedReference,
    });
    return acknowledge();
  }

  // 2-3. Verification. One call covers what used to be three inline steps: the provider parses
  // the posted body preserving posted order, fails closed if its own credentials are unset BEFORE
  // computing any digest, and authenticates the body against the shared secret, using ONLY the
  // key set of the mode the order was created in. An order whose stamp is malformed is refused
  // before any key name is read. A failed authentication must never trigger the source-IP
  // resolution -- see the provider adapter and
  // contracts/checks/payment-seam-f1/check-inbound-verify.mjs case 7.
  const verification = await verifyNotificationForOrder(
    providerId,
    { rawBody, headers: request.headers },
    lookup.issuedInTestMode,
    deps
  );

  if (!verification.verified) {
    // Every rejection stays individually diagnosable: the reason code distinguishes an
    // unconfigured gateway from a missing credential, a failed authentication, a missing
    // reference and a mode disagreement, and the reference is what an operator reconciles by.
    console.error('[tickets/itn] Notification rejected before any order was touched', {
      provider: providerId,
      reason: verification.reason,
      reference: verification.reference,
    });
    // A VALID signature whose IsTest disagrees with the order's mode: money may have moved, so
    // one capped, best-effort field records why, whatever the order's status; status and every
    // other field stay untouched. An invalid or unsigned notice reaches no write at all.
    if (verification.reason === 'mode-mismatch' && verification.mode !== null) {
      await recordPaymentModeMismatch({
        collection: ORDERS_COLLECTION,
        docId: lookup.orderId,
        mode: verification.mode,
        provider: providerId,
        rawIsTest: new URLSearchParams(rawBody).get('IsTest'),
        now: Timestamp.now(),
      });
    }
    return acknowledge();
  }

  const { notification, provider: paymentProvider, mode } = verification;
  const reference = notification.reference;

  // 4. Source IP -- LOGGED, NOT ENFORCED (2026-08-18, carried forward unchanged). A real,
  // correctly-signed sandbox notification was observed arriving from a Google Cloud address
  // that is not among the IPs the gateway's published hostnames resolve to, so enforcing
  // this check was rejecting genuine, already-authenticated payments. Body authentication
  // (step 2-3, already passed by the time this runs) plus the server round-trip confirmation
  // (step 8, the gateway's own documented anti-spoofing mechanism) remain the actual
  // security boundary; source IP is defense-in-depth only and must never be able to reject
  // a payment those two already authenticated. The provider reports the fact; this route
  // decides what to do about it, which is: write it down and carry on.
  if (notification.sourceIpTrusted === false) {
    console.warn('[tickets/itn] Source IP not in the gateway host set (logged only, not rejecting)', {
      provider: paymentProvider.id,
      reference,
      sourceIp: notification.sourceIp,
    });
  } else if (notification.sourceIpTrusted === null) {
    console.warn('[tickets/itn] Could not determine client IP (logged only, not rejecting)', {
      provider: paymentProvider.id,
      reference,
    });
  }

  // 5. The signed reference must be the one the order was found by. The lookup used the claimed
  // field of the raw body; verification re-parses it, so a disagreement is refused, never settled.
  if (reference !== claimedReference) {
    console.error('[tickets/itn] Signed reference differs from the looked-up reference -- rejecting', {
      provider: paymentProvider.id,
    });
    return acknowledge();
  }

  // 6. Idempotency fast path (optimisation only, NOT the correctness guarantee): if this read
  // already shows anything other than 'reserved', there is no transition for this notification
  // to make, so skip the amount check and the external server-confirm round-trip. This read
  // is not transactional and can be stale under concurrent deliveries, so it must never be
  // relied on for the actual write decision — see the transactional status check inside
  // markOrderAndPositionPaidByPaymentId below.
  //
  // A non-'paid' short-circuit is logged, not silent: it means money may have moved for an
  // order this handler will not mark paid (a cancelled or malformed document), and the 200
  // below stops the gateway retrying. That is deliberate — fail closed on the write, loud in
  // the log, and let an operator reconcile — but it must be visible to reconcile.
  if (lookup.status === 'already-settled') {
    if (lookup.orderStatus !== 'paid') {
      console.error('[tickets/itn] Order is not reserved — ignoring notification, no status change', {
        provider: paymentProvider.id,
        reference,
        status: lookup.orderStatus,
      });
    }
    const duplicate = describeDuplicatePayment({
      paymentProvider,
      orderStatus: lookup.orderStatus,
      orderId: lookup.orderId,
      settledPaymentId: lookup.gatewayPaymentId ?? null,
      notificationPaymentId: notification.gatewayPaymentId ?? null,
      rawStatus: notification.rawStatus,
    });
    if (duplicate) {
      // Kept as a 200 so the gateway stops retrying, but never silent: a second payment on a
      // paid order is money taken that nothing else records. No admin screen lists these, so
      // this log line is the only record; refund by order id.
      console.error('[tickets/itn] Second payment on an already-paid order — refund review needed', duplicate);
    }
    return acknowledge();
  }

  // 7. Amount match — the reserved order's server-derived amount must match what the gateway
  // says was actually charged. The provider translates its own decimal-string wire format into
  // integer cents (format translation, same category as mapStatus); judging whether that number
  // is acceptably close to our own stored figure is OUR decision and stays here. A provider that
  // decided whether an amount was acceptable would be deciding, on our behalf, whether we had
  // been paid.
  //
  // notificationAmountMatches() (above) is the pure comparison, extracted so it is testable
  // with zero I/O; it already implements the ozow-sandbox-toggle F1 (README §3b)
  // expectedGatewayAmount fallback.
  const grossAmount = notification.grossAmount;
  const grossAmountCents = notification.grossAmountCents;
  if (!notificationAmountMatches(lookup, grossAmountCents)) {
    console.error('[tickets/itn] Gross amount does not match reserved order — rejecting notification', {
      provider: paymentProvider.id,
      reference,
      grossAmount,
      orderAmount: lookup.expectedGatewayAmount ?? lookup.amount,
    });
    return acknowledge();
  }

  // 8. Status mapping -- translated ONCE, offline, BEFORE any network round trip (F31). Moving
  // this ahead of the server confirmation is a deliberate amendment of the original step order:
  // 'paid' still requires BOTH this mapping and the confirmation below, but the other statuses
  // no longer spend a confirm call only to be rejected with a misleading "confirmation failed".
  const status = paymentProvider.mapStatus(notification.rawStatus);

  // 8a. Pending (the gateway is still processing, e.g. a manual investigation): hold the seat so
  // it cannot be released at the original TTL and resold while the payment may still complete.
  // No confirm round trip -- this can only hold a seat longer, never mark anything paid, and it
  // is already gated by the verified signature, the gateway match and the amount match above.
  if (status === 'pending') {
    const held = await markOrderPaymentPendingByPaymentId({
      m_payment_id: reference,
      rawStatus: notification.rawStatus ?? '',
      now: Timestamp.now(),
      orderId: lookup.orderId,
      expectedGateway: paymentProvider.id,
      mode,
    });
    if (held.committed) {
      console.warn('[tickets/itn] Payment pending at the gateway -- seat held, not marked paid', {
        provider: paymentProvider.id,
        reference,
        rawStatus: notification.rawStatus,
        orderId: held.orderId,
      });
    } else {
      console.error('[tickets/itn] Pending hold did not commit -- order left untouched', {
        provider: paymentProvider.id,
        reference,
        rawStatus: notification.rawStatus,
        reason: held.reason,
      });
    }
    return acknowledge();
  }

  // 8b. Only 'paid' may continue. cancelled / failed / abandoned / unknown never change the order's
  // `status`: a terminal status write would make a late Complete un-settleable, and the seat
  // already releases lazily at the original TTL. Money may still have moved, so this stays loud.
  // The one write is informational: a cancelled / failed / abandoned verdict is recorded beside
  // the status (no extra read) so reconciliation does not alert on a buyer who walked away, and
  // it frees the seat. A failure to record it returns a retryable non-2xx (see the catch below).
  if (status !== 'paid') {
    try {
      await markOrderGatewayVerdictByPaymentId({
        orderId: lookup.orderId,
        status,
        now: Timestamp.now(),
        expectedGateway: paymentProvider.id,
        known: {
          gateway: lookup.gateway,
          gatewayReportedStatus: lookup.gatewayReportedStatus,
        },
      });
    } catch (error) {
      // Non-2xx so the gateway retries: the writer is idempotent and a replay repairs, whereas a 200
      // would stop the retries and leave the seat held until expiry.
      console.error('[tickets/itn] Could not record the gateway verdict -- asking the gateway to retry', {
        provider: paymentProvider.id,
        reference,
        error: safeErrorType(error),
      });
      return retryLater();
    }
    console.error('[tickets/itn] Payment status is not paid -- leaving order reserved', {
      provider: paymentProvider.id,
      reference,
      status,
      rawStatus: notification.rawStatus,
    });
    return acknowledge();
  }

  // 9. Server confirmation -- the provider posts the received data back to the gateway's own
  // validation endpoint out of band and requires its documented affirmative response. This is
  // a separate interface member rather than part of step 1 precisely so that it stays HERE,
  // after the amount check and after the settled short-circuit, exactly where the pre-F2 route
  // performed it. Folding it into verification would fire a network call on notifications this
  // route has never confirmed.
  const confirmation = await paymentProvider.confirmNotification(notification);
  if (!confirmation.confirmed) {
    console.error('[tickets/itn] Server confirmation failed -- rejecting notification', {
      provider: paymentProvider.id,
      reference,
      reason: confirmation.reason,
    });
    return confirmation.reason === 'request-failed' ? retryLater() : acknowledge();
  }

  // 10. Atomic idempotent order+position two-write. The gateway retries notification delivery
  // until it receives HTTP 200, and can genuinely deliver the same valid notification twice in
  // close succession. markOrderAndPositionPaidByPaymentId (lib/orders.ts) re-reads the order
  // fresh inside a single Firestore transaction, checks it is still 'reserved', and — only
  // then — writes 'paid' to BOTH the order and its one child position in that same transaction,
  // so whichever delivery commits first wins and a loser (duplicate delivery, or a genuine
  // concurrent notification) sees the now-'paid' order and no-ops instead of writing again.
  //
  // The input key below is a FIRESTORE DOCUMENT FIELD NAME, not a live gateway symbol: it is
  // the indexed column the orders collection has stored since F2 (ticketing-foundation) and the
  // key markOrderAndPositionPaidByPaymentId queries on the same payment reference. Renaming it
  // is a data migration, not a refactor, and is deliberately out of this feature's scope — see
  // the golden README "The one identifier the ban cannot remove yet".
  const settledAt = Timestamp.now();
  const outcome = await markOrderAndPositionPaidByPaymentId({
    m_payment_id: reference,
    gatewayPaymentId: notification.gatewayPaymentId,
    now: settledAt,
    // F2 (payment-provider-seam, orders-query-race-spec §3 "C") — step 5's lookup already
    // located this order by the same payment reference; pass its id through so the write path
    // resolves by ref instead of re-reading the orders index a second time.
    orderId: lookup.orderId,
    // F2 (ozow-payment-provider, Codex GPT-5.5 cross-model review, 2026-08-22) — this
    // notification is only ever allowed to settle an order that was created under THIS SAME
    // provider; see MarkOrderAndPositionPaidInput.expectedGateway for the full rationale.
    expectedGateway: paymentProvider.id,
    // live-beta-split F4 — re-checked inside the transaction against the order's stored stamp.
    mode,
  });

  if (!outcome.committed) {
    if (outcome.reason === 'order-payment-id-mismatch') {
      console.error(
        '[tickets/itn] Identity mismatch — the resolved order does not belong to this notification, order left untouched',
        { provider: paymentProvider.id, reference, reason: outcome.reason }
      );
    } else if (outcome.reason === 'order-mode-mismatch') {
      console.error(
        '[tickets/itn] Mode mismatch — order stamp differs from the notification key mode, order left untouched',
        { provider: paymentProvider.id, reference, reason: outcome.reason, notificationMode: mode }
      );
    } else if (outcome.reason === 'order-gateway-mismatch') {
      console.error(
        '[tickets/itn] Gateway mismatch — order was created under a different provider, order left untouched',
        {
          provider: paymentProvider.id,
          reference,
          reason: outcome.reason,
          storedGateway: outcome.storedGateway,
          expectedGateway: outcome.expectedGateway,
        }
      );
    } else {
      console.error('[tickets/itn] Transactional order+position update did not commit', {
        provider: paymentProvider.id,
        reference,
        reason: outcome.reason,
      });
    }
    return acknowledge();
  }

  // Mail environment comes from the order itself (a webhook's host is unknown): live only for a
  // record stamped live; a record without a stamp is beta (spec DR1/DR2).
  const orderEnv = envOfPaymentRecord(lookup.issuedInTestMode);

  // 11. Post-commit confirmation email hookup. deliverConfirmationEmailAfterCommit isolates any
  // failure from this response: the payment is already committed above and must never be rolled
  // back, retried, or hidden behind a 5xx because a delivery receipt failed to send.
  let receiptFailed = false;
  let receiptError: unknown;
  await deliverConfirmationEmailAfterCommit(
    () => withReceiptSendCap(async () => {
      // Per-ticket-type email facts (used only once TICKET_TYPE_EMAILS_LIVE is on): the stored
      // order price, and the buyer's chosen day read back from the paid order (never throws).
      const chosenDays = await loadChosenDays(reference);
      const firstChosenDay = chosenDays.get(outcome.positions[0]?.bookingRef) ?? null;
      await sendConfirmationEmail({
        env: orderEnv,
        orderId: outcome.orderId,
        buyerEmail: outcome.buyerEmail,
        buyerName: outcome.buyerName,
        recoveryToken: outcome.recoveryToken,
        orderReference: reference,
        positions: outcome.positions,
        ...buildOrderEmailFields(lookup.amount, firstChosenDay),
      });
    }),
    (error) => {
      receiptFailed = true;
      receiptError = error;
      console.error('[tickets/itn] Confirmation email failed — payment already committed, not rolled back', {
        provider: paymentProvider.id,
        reference,
        orderId: outcome.orderId,
        error: safeErrorType(error),
      });
    }
  );

  // The receipt outcome is recorded on the order (best effort, capped at 2 s, never throws) so a
  // failed receipt is visible; see lib/receipt-record.ts. It sits after the send and before the
  // admin notice, and only this call, the one that settled the order, reaches it.
  await recordReceiptOutcome({
    orderId: outcome.orderId,
    now: Timestamp.now(),
    failed: receiptFailed,
    error: receiptError,
  });

  // 12. Admin ticket-sale notice, once per order. Reached only when THIS call's transaction moved
  // the order from 'reserved' to 'paid' (the `!outcome.committed` return above), so a re-sent
  // notification, which finds the order already paid, never sends a second one. Same isolation as
  // the receipt: a failure is logged (error name only, a mailer message can embed an address) and
  // never rolls back or blocks the settlement.
  await deliverConfirmationEmailAfterCommit(
    () =>
      sendTicketSaleAdminNotice({
        env: orderEnv,
        orderReference: reference,
        buyerName: outcome.buyerName,
        buyerEmail: outcome.buyerEmail,
        positions: outcome.positions,
        total: lookup.amount,
        adminUrl: `${mailOriginsFor(orderEnv).saoc}/admin/tickets`,
        receiptFailed,
      }),
    (error) => {
      console.error('[tickets/itn] Admin ticket-sale notice failed — payment already committed, not rolled back', {
        provider: paymentProvider.id,
        reference,
        orderId: outcome.orderId,
        error: error instanceof Error ? error.name : 'unknown error',
      });
    }
  );

  // 13. Late-payment flag, strictly after the commit, the receipt and the admin notice, so it can
  // delay neither of them. Only this call, the one that moved the order to paid, gets here (a
  // duplicate returned at `!outcome.committed` above). Best effort and time-capped; it never
  // throws and never changes the response. See lib/late-settlement-flag.ts.
  await flagLateSettlement(
    {
      orderId: outcome.orderId,
      reference,
      positions: outcome.positions.map((position) => ({
        ticketType: position.ticketType,
        chosenDay: position.chosenDay,
      })),
      expiresAt: lookup.expiresAt,
      settledAt,
    },
    { loadCapacity: loadLateSettlementCapacity }
  );

  return acknowledge();
}
