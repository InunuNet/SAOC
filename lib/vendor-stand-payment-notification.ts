import { NextRequest, NextResponse } from 'next/server';
import { getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore';

import { envOfPaymentRecord, issuedInTestModeFor, orderModeMatches } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { readBodyTextWithinLimit } from '@/lib/request-guards';
import { recordPaymentModeMismatch } from '@/lib/payment-mode-mismatch';
import { peekNotificationReference, verifyNotificationForOrder } from '@/lib/payments';
import type { ProviderFactoryDeps } from '@/lib/payments';
import {
  VENDOR_STAND_ORDERS_COLLECTION,
  parseVendorSubmissionIdFromStandOrderRef,
  parseAttemptIdFromStandOrderRef,
} from '@/lib/vendor-stand-orders';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import { vendorStandOrderAmountMatches } from '@/lib/vendor-stand-order-amount';
import {
  actOnConfirmedStandPayment,
  appendStandPaymentException,
  buildAdoptionPatch,
  buildStandPaymentException,
  classifyStandNotificationAttempt,
  decideStandPaidNotification,
  isStandPaymentExceptionRecorded,
  markSupersededAttemptPending,
  sameStandPaidDecision,
  stampForVerification,
} from '@/lib/vendor-stand-attempts';
import type {
  ConfirmedStandPaymentAction,
  PaidNotificationFacts,
  StandPaymentExceptionKind,
  SupersededStandAttempt,
} from '@/lib/vendor-stand-attempts';
import { deliverConfirmationEmailAfterCommit } from '@/lib/confirmation-email';
import { sendVendorPaymentAdminNoticeEmail } from '@/lib/vendor-payment-admin-notice';
import { sendVendorPaymentConfirmationEmail } from '@/lib/vendor-payment-confirmation';
import { mailOriginsFor } from '@/lib/mail-origins';
import { runListingSyncAfterCommit, syncVendorListingAfterPayment } from '@/lib/vendor-listing-sync';

/**
 * Vendor stand-payment notification handler -- SECURITY BOUNDARY, FAIL CLOSED (mission
 * vendor-gated-registration-flow, M3/F31). Mirrors lib/tickets-notification.ts's shape:
 * shared by two thin per-gateway routes (payfast-itn, ozow-itn) so neither route names the
 * other's provider. See contracts/golden/vendor-gated-registration-flow-m3/README.md
 * "Settlement -- one shared handler, two thin per-gateway routes, full idempotency" for the
 * full decision record and step ordering, which is load-bearing.
 *
 * Every check below must pass before a vendorStandOrders doc is ever flipped to 'paid'. Any
 * single failure logs which check failed and leaves both documents untouched -- we still
 * return HTTP 200 so the gateway stops retrying, but a 200 response here never implies the
 * payment was accepted.
 */

/** A real gateway notification is a ~20 field form (well under 2 KB); this leaves wide headroom.
 *  Same cap as the ticket notification routes. */
const MAX_NOTIFICATION_BODY_BYTES = 16 * 1024;

/** Always 200 -- the gateway must stop retrying regardless of validation outcome. */
function acknowledge(): NextResponse {
  return NextResponse.json({ received: true }, { status: 200 });
}

/** 503 so the gateway retries: only for a status check that FAILED to run (timeout or 5xx), not
 *  for an answer. Mirrors retryLater() in lib/tickets-notification.ts. */
function retryLater(): NextResponse {
  return NextResponse.json({ received: false }, { status: 503 });
}

/** F2 (vendor-stand-payment-confirm-gate) -- a hung downstream email send must not block its
 *  sibling send or the gateway's 200 ack, now that the two sends below are fired concurrently.
 *  See contracts/golden/vendor-stand-payment-confirm-gate/README.md "Choosing the timeout
 *  value" for why 5000ms and why concurrency alone / a timeout alone are each insufficient. */
const EMAIL_SEND_TIMEOUT_MS = 5000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`email send timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** F5 (vendor-stand-payment-confirm-gate) -- best-effort log-hygiene redaction, NOT a general
 *  PII scrubber (see the golden README's "F5 -- what redaction is not"). Applied to caught
 *  mailer/provider error messages before they reach console.error, since those messages can
 *  embed the offending recipient's real email address at runtime. */
const EMAIL_ADDRESS_PATTERN = /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+/g;

function redactEmailAddresses(message: string): string {
  return message.replace(EMAIL_ADDRESS_PATTERN, '[redacted-email]');
}

/** G1 (vendor-flow-notifications) -- the businessName/contactPersonName/standOrderRef needed
 *  for the payment-received admin notice, captured from inside the transaction (the only place
 *  submissionRef's data is read) but sent strictly OUTSIDE it. See the module doc comment.
 *  F1 (vendor-payment-confirmation) widens this with contactEmail/boothSize/amount -- no
 *  second Firestore read is needed: boothSize/amount come from the `order` document this
 *  function already reads inside the transaction (order-time fields, no staleness question),
 *  while contactEmail comes from that SAME EXISTING submission read below (the vendor's
 *  CURRENT contact details, not a stale initiate-time snapshot). See
 *  contracts/contract-vendor-payment-confirmation.yaml's F1 "GROUND TRUTH CORRECTED" note. */
interface PaidNotice {
  businessName: string;
  contactPersonName: string;
  standOrderRef: string;
  contactEmail: string | null;
  boothSize: 1 | 2 | 3;
  amount: number;
  /** The stand order's own environment (a webhook's host is unknown), split F5. */
  env: ReturnType<typeof envOfPaymentRecord>;
}

/** SEC-22 (D6): a confirmed payment that did not settle the stand, emailed to the admin after commit. */
interface ExceptionNotice {
  kind: StandPaymentExceptionKind;
  businessName: string;
  contactPersonName: string;
  standOrderRef: string;
  gatewayPaymentId: string | null;
  grossAmountCents: number | null;
  env: ReturnType<typeof envOfPaymentRecord>;
}

type StandOrder = {
  gateway?: string;
  status?: string;
  amount?: number;
  expectedGatewayAmount?: number | null;
  boothSize?: 1 | 2 | 3;
  attemptId?: string;
  issuedInTestMode?: unknown;
  businessName?: string;
  supersededAttempts?: unknown;
  paymentExceptions?: unknown;
  paymentExceptionsOverflow?: unknown;
  gatewayPaymentId?: string | null;
};

type SubmissionNames = {
  businessName?: string;
  contactPersonName?: string;
  contactEmail?: string;
  paymentReference?: string;
};

const GATEWAY_DISPLAY_NAMES: Record<string, string> = { ozow: 'Ozow', payfast: 'PayFast' };

export interface VendorStandPaymentNotificationDeps {
  db?: ReturnType<typeof getFirestore>;
  /** Injected by tests so no real key is read (live-beta-split F4). */
  providerDeps?: ProviderFactoryDeps;
  /** vendor-listing-finish: the post-commit listing publish; injected by tests, default
   *  lib/vendor-listing-sync.ts. Runs only for a live order this delivery flipped to paid. */
  syncListingAfterPayment?: (vendorSubmissionId: string) => Promise<void>;
  /** Bound on the listing sync; tests shorten it. Default LISTING_SYNC_TIMEOUT_MS. */
  listingSyncTimeoutMs?: number;
}

export async function POST(
  providerId: string,
  request: NextRequest,
  deps: VendorStandPaymentNotificationDeps = {},
): Promise<NextResponse> {
  // An oversize body is acknowledged without being verified, so the sender stops retrying and
  // none of the per-rejection logging below runs -- the same response the ticket routes give.
  // This is the only read of the body: both per-gateway routes pass the request straight in.
  const rawBody = await readBodyTextWithinLimit(request, MAX_NOTIFICATION_BODY_BYTES);
  if (rawBody === null) return acknowledge();

  // live-beta-split F4 (amended 5 Dec) -- the stand ORDER fixes the mode, so it is read FIRST, by
  // the stand-order reference the (still unauthenticated) body claims, before any key name is
  // read. The claim is used for this lookup only; the signature check below decides whether it
  // is believed. The notify host is irrelevant and there is no fallback to the other mode's key.
  //
  // 1. Parse vendorSubmissionId out of the claimed reference by stripping the fixed 'VSO-' prefix.
  // Malformed/missing -> log, no-op. This is what tells us this notification belongs to a
  // STAND booking, not a ticket order -- a ticket order's m_payment_id never carries this
  // prefix, so a notification meant for the ticket ITN route arriving here (or vice versa)
  // is refused here rather than misparsed.
  const claimedReference = peekNotificationReference(providerId, rawBody);
  const vendorSubmissionId = claimedReference
    ? parseVendorSubmissionIdFromStandOrderRef(claimedReference)
    : null;
  if (!claimedReference || !vendorSubmissionId) {
    console.error('[vendors/stand-payment] Reference is not a stand-order reference -- ignoring', {
      provider: providerId,
      reference: claimedReference ? redactEmailAddresses(claimedReference) : null,
    });
    return acknowledge();
  }

  const db = deps.db ?? getFirestore(initAdmin());
  const standOrderRef = db.collection(VENDOR_STAND_ORDERS_COLLECTION).doc(vendorSubmissionId);
  const submissionRef = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(vendorSubmissionId);

  const preReadSnapshot = await standOrderRef.get();
  if (!preReadSnapshot.exists) {
    console.error('[vendors/stand-payment] No stand order found for reference -- ignoring notification', {
      provider: providerId,
      vendorSubmissionId,
    });
    return acknowledge();
  }
  const preOrder = preReadSnapshot.data() as StandOrder | undefined;
  // SEC-22 (D3): which attempt does this notification belong to (current, superseded, unknown)?
  // The claimed suffix picks the stamp whose key verifies the signature; the signed reference is
  // compared with the claim below, so a forged suffix cannot change what is settled.
  const notificationAttemptId = parseAttemptIdFromStandOrderRef(claimedReference);
  const attempt = classifyStandNotificationAttempt(preOrder, notificationAttemptId);

  // 2. Verification -- the provider parses the posted body, fails closed if its own credentials
  // are unset, and authenticates the body against the shared secret, using ONLY the key set of
  // the mode the stand order was created in. A malformed stamp is refused before any key name is
  // read. The notice's IsTest must equal that mode (checked by the adapter).
  const verification = await verifyNotificationForOrder(
    providerId,
    { rawBody, headers: request.headers },
    stampForVerification(preOrder, attempt),
    deps.providerDeps,
  );
  if (!verification.verified) {
    // F8 (vendor-stand-payment-confirm-gate) -- `verification.reference` is read straight off
    // an unsigned/malformed notification's wire field, before any parsing or ownership check --
    // it is entirely ATTACKER-CONTROLLED at this point and can embed an arbitrary string,
    // including a real or fabricated email address. Reuses F5's existing redaction helper (same
    // best-effort log-hygiene shape, no second way of doing the same thing) -- see the golden
    // README's "F8" for why this is a different fix site from F5's caught-mailer-error redaction.
    console.error('[vendors/stand-payment] Notification rejected before any order was touched', {
      provider: providerId,
      reason: verification.reason,
      reference: verification.reference ? redactEmailAddresses(verification.reference) : verification.reference,
    });
    // A VALID signature whose IsTest disagrees with the order's mode: one capped, best-effort
    // field records why, whatever the order's status; status and every other field stay
    // untouched. An invalid or unsigned notice writes nothing.
    if (verification.reason === 'mode-mismatch' && verification.mode !== null && preOrder) {
      await recordPaymentModeMismatch({
        collection: VENDOR_STAND_ORDERS_COLLECTION,
        docId: standOrderRef.id,
        mode: verification.mode,
        provider: providerId,
        rawIsTest: new URLSearchParams(rawBody).get('IsTest'),
        now: Timestamp.now(),
      });
    }
    return acknowledge();
  }

  const { notification, provider: paymentProvider, mode } = verification;

  // The signed reference must be the one the order was found by (verification re-parses the body).
  if (notification.reference !== claimedReference) {
    console.error('[vendors/stand-payment] Signed reference differs from the looked-up reference -- ignoring', {
      provider: paymentProvider.id,
      vendorSubmissionId,
    });
    return acknowledge();
  }

  // 3. Translate the gateway's own status vocabulary ONCE, offline -- pure, no I/O.
  const status = paymentProvider.mapStatus(notification.rawStatus);

  // G1 (vendor-flow-notifications) -- assigned only on the 'paid' path, from inside the
  // settlement transaction below (the only place submissionRef's data is read), but sent
  // strictly AFTER that transaction resolves.
  let paidNotice: PaidNotice | null = null;
  // set only inside the paid branch of the settlement transaction, for a live stand order,
  // and acted on strictly AFTER that transaction commits. Reset per attempt.
  let listingSubmissionId: string | null = null;
  // SEC-22 (D6): set only inside the paid transaction when a confirmed payment is recorded as an
  // exception; sent strictly after commit.
  // Assigned inside the transaction callback; the cast stops TS narrowing the let to `null`.
  let exceptionNotice = null as ExceptionNotice | null;

  // F6 -- everything below runs inside a nested, VOID-returning closure so every guard exit can
  // use a bare `return;` (mirroring the pre-F6 shape, where these same guards lived inside a
  // void-returning transaction callback) while POST itself still always acknowledges HTTP 200
  // exactly ONCE, at the very end (step 5 below, after the paidNotice email section) --
  // unchanged from this file's "always 200" contract.
  let statusCheckFailed = false;
  await settle();
  // Audit F5: the vendor may have paid and we could not ask the gateway. Answering 200 would stop
  // the retries and nothing reconciles stand orders, so the order would stay pending for good.
  if (statusCheckFailed) return retryLater();

  async function settle(): Promise<void> {
    // F6 (vendor-stand-payment-confirm-gate) -- fixes a defect IN F1's OWN fix. F1 originally
    // placed `paymentProvider.confirmNotification()` INSIDE `db.runTransaction(...)`, but
    // Firestore replays a transaction callback from scratch on write contention -- confirm is a
    // real external network call, not a Firestore operation, so a replay could genuinely confirm
    // on a discarded attempt and then see a transient failure on the committing retry, losing a
    // real payment silently and permanently while still acking HTTP 200. Fix: confirm now runs
    // EXACTLY ONCE, entirely OUTSIDE and BEFORE any Firestore transaction -- mirroring
    // lib/tickets-notification.ts's own step 5-8 shape (non-transactional lookup -> settled/
    // amount short-circuits -> confirm, once, no transaction open) rather than the sibling path's
    // exact code shape (see this file's module doc comment and the golden README's "Design
    // intent" for why one shared transaction body was originally chosen and why F6 changes that).
    // A Firestore retry can no longer re-invoke confirm at all, because confirm no longer runs
    // inside the retried section. The settlement transaction below RE-VERIFIES every one of these
    // same guards at write time (the actual correctness guarantee, since state can change between
    // this pre-read and the transaction -- e.g. a concurrent duplicate delivery) -- this
    // non-transactional pre-read is an optimisation that decides whether confirming is even worth
    // attempting, same relationship as lib/orders.ts's markOrderAndPositionPaidByPaymentId's own
    // re-check-then-write pattern. See the golden README's "F6" for the full decision record.
    // SEC-22 (D3/D6): a PAID notification is decided by decideStandPaidNotification (replay,
    // ignore, settle the current or a superseded attempt, or record an exception), which also
    // covers the gateway, status and attempt guards below. Confirmed money is never dropped.
    if (status === 'paid') {
      await settlePaid();
      return;
    }

    // SEC-22 (D3): a gateway-Pending report for an attempt a re-initiate has replaced is kept on
    // that attempt's ledger entry, so the bank's clearing window keeps it in the ledger.
    if (status === 'pending' && attempt.kind === 'superseded') {
      await recordSupersededPending(attempt.entry);
      return;
    }

    // Cross-gateway guard -- a payfast notification must never settle an order created under
    // Ozow, or vice versa. Same reasoning as lib/orders.ts's markOrderAndPositionPaidByPaymentId
    // expectedGateway check. Re-verified inside the transaction below.
    if (preOrder?.gateway !== paymentProvider.id) {
      console.error('[vendors/stand-payment] Gateway mismatch -- order left untouched', {
        provider: paymentProvider.id,
        vendorSubmissionId,
        storedGateway: preOrder?.gateway,
      });
      return;
    }

    // Idempotency -- a duplicate/replayed notification for an already-settled order (paid, failed,
    // or cancelled) no-ops. Re-verified transactionally.
    if (preOrder?.status !== 'pending') {
      return;
    }

    // F3 (vendor-stand-payment-confirm-gate) -- attempt-identity guard for the pending, failed and
    // cancelled notifications: only the order's current attempt may change it. An order with no
    // attemptId keeps the migration-window carve-out (classified 'current'). A notification with
    // no parseable suffix, or one that is not the current attempt, is ignored.
    if (preOrder?.attemptId && attempt.kind !== 'current') {
      console.error(
        '[vendors/stand-payment] Notification belongs to a superseded payment attempt -- ignoring',
        { vendorSubmissionId },
      );
      return;
    }

    if (status === 'pending') {
      // F31 -- the gateway is still processing (Pending / PendingInvestigation). Record a marker
      // so initiate and the payment page can refuse a second payment while the first may still
      // complete; the order stays 'pending', nothing is marked paid and no email is sent. No
      // confirm call: this write can only block a re-initiate, never settle anything. Same
      // amount guard as the paid path, and every guard is re-verified at write time.
      if (!vendorStandOrderAmountMatches(preOrder ?? {}, notification.grossAmountCents)) {
        console.error('[vendors/stand-payment] Pending gross amount does not match stand order -- ignoring', {
          provider: paymentProvider.id,
          vendorSubmissionId,
          grossAmountCents: notification.grossAmountCents,
        });
        return;
      }
      await db.runTransaction(async (transaction) => {
        const orderDoc = await transaction.get(standOrderRef);
        const order = orderDoc.data() as StandOrder | undefined;
        if (
          !orderDoc.exists ||
          order?.gateway !== paymentProvider.id ||
          !orderModeMatches(order?.issuedInTestMode, mode) ||
          order?.status !== 'pending'
        ) {
          return;
        }
        if (order?.attemptId) {
          const notificationAttemptId = parseAttemptIdFromStandOrderRef(notification.reference);
          if (notificationAttemptId !== order.attemptId) {
            return;
          }
        }
        if (!vendorStandOrderAmountMatches(order ?? {}, notification.grossAmountCents)) {
          return;
        }
        transaction.update(standOrderRef, {
          gatewayPending: {
            rawStatus: notification.rawStatus,
            attemptId: order?.attemptId ?? null,
            at: Timestamp.now(),
          },
        });
      });
    } else if (status === 'failed' || status === 'cancelled') {
      // F6 -- no confirm call on this path (unchanged scope, see the golden README's "F1" /
      // "Interaction..." note: the confirm gate only ever applied to the 'paid' write). Still
      // transactional, and still re-verifies the same guards at write time.
      await db.runTransaction(async (transaction) => {
        const orderDoc = await transaction.get(standOrderRef);
        const order = orderDoc.data() as StandOrder | undefined;
        if (
          !orderDoc.exists ||
          order?.gateway !== paymentProvider.id ||
          !orderModeMatches(order?.issuedInTestMode, mode) ||
          order?.status !== 'pending'
        ) {
          return;
        }
        if (order?.attemptId) {
          const notificationAttemptId = parseAttemptIdFromStandOrderRef(notification.reference);
          if (notificationAttemptId !== order.attemptId) {
            return;
          }
        }
        transaction.update(standOrderRef, { status, failedAt: Timestamp.now() });
      });
    } else {
      console.error('[vendors/stand-payment] Notification status is not actionable -- leaving order pending', {
        provider: paymentProvider.id,
        vendorSubmissionId,
        status,
        rawStatus: notification.rawStatus,
      });
    }
  }

  /**
   * SEC-22 (D3) -- a gateway-Pending report for a superseded attempt. No confirm call: like the
   * current attempt's marker it can only keep an attempt in the ledger, never settle anything.
   * The entry's own gateway, amount and stamp are the guards, re-verified at write time.
   */
  async function recordSupersededPending(entry: SupersededStandAttempt): Promise<void> {
    const matchesEntry =
      entry.gateway === paymentProvider.id &&
      vendorStandOrderAmountMatches({ ...entry }, notification.grossAmountCents);
    if (!matchesEntry) {
      console.error('[vendors/stand-payment] Pending report for a superseded attempt does not match it -- ignoring', {
        provider: paymentProvider.id,
        vendorSubmissionId,
      });
      return;
    }
    await db.runTransaction(async (transaction) => {
      const orderDoc = await transaction.get(standOrderRef);
      const order = orderDoc.data() as StandOrder | undefined;
      if (!orderDoc.exists || !order || order.status === 'paid') return;
      const txAttempt = classifyStandNotificationAttempt(order, notificationAttemptId);
      if (txAttempt.kind !== 'superseded' || !orderModeMatches(txAttempt.entry.issuedInTestMode, mode)) return;
      const ledger = markSupersededAttemptPending(order.supersededAttempts, txAttempt.entry.attemptId, {
        rawStatus: notification.rawStatus,
        attemptId: txAttempt.entry.attemptId,
        at: Timestamp.now(),
      });
      if (ledger) transaction.update(standOrderRef, { supersededAttempts: ledger });
    });
  }

  /** The admin notice for a confirmed payment that did not settle the stand. */
  function exceptionNoticeFor(
    kind: StandPaymentExceptionKind,
    submission: SubmissionNames | undefined,
    order: StandOrder | undefined,
    env: ReturnType<typeof envOfPaymentRecord>,
  ): ExceptionNotice {
    return {
      kind,
      businessName: submission?.businessName || order?.businessName || '',
      contactPersonName: submission?.contactPersonName || '',
      standOrderRef: notification.reference,
      gatewayPaymentId: notification.gatewayPaymentId ?? null,
      grossAmountCents: notification.grossAmountCents ?? null,
      env,
    };
  }

  /**
   * SEC-22 -- the whole 'paid' path. Pre-read decision -> gateway confirm, once, outside any
   * transaction (F6) -> one transaction that re-reads, re-decides and ACTS on the fresh decision
   * (actOnConfirmedStandPayment): settle, adopt the superseded attempt, or record an exception.
   * Once the gateway has confirmed, the only no-write exit is this exact gateway payment already
   * being recorded. Replay and ignore on the pre-read never reach the confirm call. Nothing here
   * refunds.
   */
  function paidFacts(): PaidNotificationFacts {
    return {
      providerId: paymentProvider.id,
      gatewayPaymentId: notification.gatewayPaymentId ?? null,
      grossAmountCents: notification.grossAmountCents ?? null,
    };
  }

  async function settlePaid(): Promise<void> {
    const facts = paidFacts();
    const preDecision = decideStandPaidNotification({ order: preOrder, attempt, facts });
    if (preDecision.action === 'replay') return;
    if (preDecision.action === 'ignore') {
      console.error('[vendors/stand-payment] Paid notification ignored -- order left untouched', {
        provider: paymentProvider.id,
        vendorSubmissionId,
        reason: preDecision.reason,
        grossAmountCents: notification.grossAmountCents,
      });
      return;
    }
    if (
      preDecision.action === 'record' &&
      isStandPaymentExceptionRecorded(
        preOrder?.paymentExceptions,
        buildStandPaymentException({
          kind: preDecision.kind,
          attemptId: notificationAttemptId,
          facts,
          recordedAt: new Date(),
        }),
        preOrder?.paymentExceptionsOverflow,
      )
    ) {
      return;
    }

    // F1 (vendor-stand-payment-confirm-gate) -- the gateway's own out-of-band server-confirm
    // round trip. Signature verification alone proves the shared secret signed the body, not that
    // the gateway processed a payment. Reason-agnostic and fail closed. Runs ONCE, here (F6).
    const confirmation = await paymentProvider.confirmNotification(notification);
    // Only a status check that failed to RUN asks the gateway to retry (503).
    statusCheckFailed = !confirmation.confirmed && confirmation.reason === 'request-failed';
    if (!confirmation.confirmed) {
      console.error('[vendors/stand-payment] Server confirmation failed -- rejecting notification', {
        provider: paymentProvider.id,
        vendorSubmissionId,
        reason: confirmation.reason,
      });
      return;
    }

    await db.runTransaction(async (transaction) => {
      // Per-attempt reset: Firestore replays this callback from scratch on contention.
      paidNotice = null;
      listingSubmissionId = null;
      exceptionNotice = null;

      // Every transaction.get() precedes every write.
      const orderDoc = await transaction.get(standOrderRef);
      const submissionDoc = await transaction.get(submissionRef);
      const submission = submissionDoc.data() as SubmissionNames | undefined;
      const order = orderDoc.data() as StandOrder | undefined;
      // The environment the confirmed payment itself was made in (the verified mode).
      const paymentEnv = envOfPaymentRecord(issuedInTestModeFor(mode));
      if (!orderDoc.exists || !order) {
        // Confirmed money with no order left to record it on: the admin is told. A gateway retry
        // stops at the pre-read (no order), so this goes out once.
        console.error('[vendors/stand-payment] Confirmed payment but the stand order is gone -- admin emailed', {
          vendorSubmissionId,
        });
        exceptionNotice = exceptionNoticeFor('unmatched', submission, undefined, paymentEnv);
        return;
      }
      const txAttempt = classifyStandNotificationAttempt(order, notificationAttemptId);
      if (!orderModeMatches(stampForVerification(order, txAttempt), mode)) {
        // A live order replaced this beta order while the gateway confirmed a sandbox payment. The
        // live order is not written with a test payment; the beta admins are told instead. A retry
        // now fails verification against the live order's key, so this goes out once.
        console.error(
          '[vendors/stand-payment] Confirmed payment belongs to the other environment now -- admin emailed',
          { vendorSubmissionId },
        );
        exceptionNotice = exceptionNoticeFor('unmatched', submission, order, paymentEnv);
        return;
      }
      const decision = decideStandPaidNotification({ order, attempt: txAttempt, facts });
      if (!sameStandPaidDecision(preDecision, decision)) {
        console.warn(
          '[vendors/stand-payment] Stand order changed while the gateway confirmed -- acting on the fresh decision',
          { vendorSubmissionId, before: preDecision.action, now: decision.action },
        );
      }
      const action = actOnConfirmedStandPayment({ decision, order, facts });
      if (action.action === 'skip') return;
      const now = Timestamp.now();
      const env = envOfPaymentRecord(order.issuedInTestMode);
      if (action.action === 'record') {
        recordConfirmedException(transaction, action.kind, order, submission, now, env);
        return;
      }
      settleConfirmed(transaction, action, order, submission, now, env);
    });
  }

  /** Records a confirmed payment that did not settle the stand, deduped by gateway payment id,
   *  and queues its admin email. At the list cap it goes to the overflow, never nowhere. */
  function recordConfirmedException(
    transaction: Transaction,
    kind: StandPaymentExceptionKind,
    order: StandOrder,
    submission: SubmissionNames | undefined,
    now: Timestamp,
    env: ReturnType<typeof envOfPaymentRecord>,
  ): void {
    const entry = buildStandPaymentException({
      kind,
      attemptId: notificationAttemptId,
      facts: paidFacts(),
      recordedAt: now.toDate(),
    });
    const appended = appendStandPaymentException(order.paymentExceptions, entry, order.paymentExceptionsOverflow);
    if (appended.outcome === 'already-recorded') return;
    if (appended.outcome === 'added') {
      transaction.update(standOrderRef, { paymentExceptions: appended.exceptions });
    } else {
      transaction.update(standOrderRef, { paymentExceptionsOverflow: appended.overflow });
      console.error(
        '[vendors/stand-payment] Payment exception list is full -- counted in the overflow, admin emailed',
        { vendorSubmissionId, overflowCount: appended.overflow.count, retryRecognised: appended.keyStored },
      );
    }
    exceptionNotice = exceptionNoticeFor(kind, submission, order, env);
  }

  /** Settles the stand on the attempt the vendor paid: the current one, or a superseded one
   *  (adoption, on that attempt's own terms). Queues the receipt, admin notice and listing sync. */
  function settleConfirmed(
    transaction: Transaction,
    action: Extract<ConfirmedStandPaymentAction, { action: 'settle' }>,
    order: StandOrder,
    submission: SubmissionNames | undefined,
    now: Timestamp,
    env: ReturnType<typeof envOfPaymentRecord>,
  ): void {
    const terms = action.source === 'superseded' ? action.entry : order;
    const termsBoothSize = terms.boothSize;
    const termsAmount = terms.amount;
    if (
      submission?.businessName &&
      submission.contactPersonName &&
      (termsBoothSize === 1 || termsBoothSize === 2 || termsBoothSize === 3) &&
      typeof termsAmount === 'number'
    ) {
      paidNotice = {
        businessName: submission.businessName,
        contactPersonName: submission.contactPersonName,
        standOrderRef: notification.reference,
        // The vendor's CURRENT contact details, not the initiate-time snapshot.
        contactEmail: submission.contactEmail?.trim() || null,
        boothSize: termsBoothSize,
        amount: termsAmount,
        env,
      };
    } else {
      // F4 -- settlement continues (money already moved) but the skipped emails are not silent.
      console.error(
        '[vendors/stand-payment] Paid order settled but submission or order terms are incomplete -- no confirmation emails sent',
        { vendorSubmissionId },
      );
    }
    const gatewayPaymentId = paidFacts().gatewayPaymentId;
    if (action.source === 'superseded') {
      transaction.update(
        standOrderRef,
        buildAdoptionPatch({ order, entry: action.entry, gatewayPaymentId, paidAt: now, now: now.toDate() }),
      );
    } else {
      transaction.update(standOrderRef, { status: 'paid', paidAt: now, gatewayPaymentId });
    }
    // The vendor is never asked for a payment reference: settlement fills it from the gateway
    // reference, only when the submission has none (an older vendor-typed value is kept).
    const hasReference = typeof submission?.paymentReference === 'string' && submission.paymentReference.trim() !== '';
    transaction.update(
      submissionRef,
      hasReference
        ? { paymentReceived: true }
        : { paymentReceived: true, paymentReference: notification.reference },
    );
    // A sandbox (beta) order never publishes to the shared Sanity dataset.
    if (env === 'live') {
      listingSubmissionId = vendorSubmissionId;
    }
  }

  // vendor-listing-finish -- the listing publish starts after the settlement transaction has
  // committed, beside the emails, never inside the transaction. It never rejects and is bounded.
  const listingTarget: string | null = listingSubmissionId;
  const listingPromise = listingTarget
    ? runListingSyncAfterCommit(
        () => (deps.syncListingAfterPayment ?? syncVendorListingAfterPayment)(listingTarget),
        deps.listingSyncTimeoutMs,
      )
    : Promise.resolve();

  // 5. G1 (vendor-flow-notifications) -- fired STRICTLY OUTSIDE the transaction above, once,
  // wrapped in the REAL deliverConfirmationEmailAfterCommit so a failed send never blocks the
  // gateway's 200 acknowledgement.
  if (paidNotice) {
    // Captured into a const so the closure below (which TypeScript cannot narrow through, since
    // `paidNotice` is an outer `let`) always sees the non-null value proven by this `if`.
    const notice: PaidNotice = paidNotice;

    // F2 (vendor-stand-payment-confirm-gate) -- both sends below are built as promises first,
    // then awaited together via Promise.allSettled, so a hung send cannot block its sibling or
    // the gateway's 200 ack. Each send is individually bounded by withTimeout() and its own
    // rejection is already caught by deliverConfirmationEmailAfterCommit's onError -- neither
    // promise here should itself reject.
    const adminNoticePromise = deliverConfirmationEmailAfterCommit(
      () =>
        withTimeout(
          sendVendorPaymentAdminNoticeEmail({
            env: notice.env,
            businessName: notice.businessName,
            contactPersonName: notice.contactPersonName,
            standOrderRef: notice.standOrderRef,
            reviewUrl: `${mailOriginsFor(notice.env).saoc}/admin/vendors`,
          }),
          EMAIL_SEND_TIMEOUT_MS,
        ),
      (error) => {
        // F5 (vendor-stand-payment-confirm-gate) -- redact before logging: a caught mailer
        // error's message can embed a real recipient email address at runtime.
        console.error(
          '[vendors/stand-payment] Payment admin notice email failed (non-fatal):',
          error instanceof Error ? redactEmailAddresses(error.message) : 'unknown error',
        );
      },
    );

    // F1 (vendor-payment-confirmation) -- the NEW vendor-facing receipt, independently wrapped
    // and fired inside the SAME `if (paidNotice)` block as the admin notice above (not a
    // second, separately-gated `if`) so it inherits the exact same idempotency guarantee. A
    // submission missing/blank contactEmail must never suppress the admin notice above -- it
    // only skips this vendor send, logging just the vendorSubmissionId (never a submitted
    // field) so the gap is diagnosable without becoming a second PII leak.
    const noticeContactEmail = notice.contactEmail;
    const vendorReceiptPromise = noticeContactEmail
      ? deliverConfirmationEmailAfterCommit(
          () =>
            withTimeout(
              sendVendorPaymentConfirmationEmail({
                env: notice.env,
                businessName: notice.businessName,
                contactEmail: noticeContactEmail,
                boothSize: notice.boothSize,
                amount: notice.amount,
                standOrderRef: notice.standOrderRef,
              }),
              EMAIL_SEND_TIMEOUT_MS,
            ),
          (error) => {
            // F5 (vendor-stand-payment-confirm-gate) -- redact before logging, same reasoning
            // as the admin-notice onError above.
            console.error(
              '[vendors/stand-payment] Vendor payment confirmation email failed (non-fatal):',
              error instanceof Error ? redactEmailAddresses(error.message) : 'unknown error',
            );
          },
        )
      : (() => {
          console.error(
            '[vendors/stand-payment] Paid submission has no contactEmail -- vendor payment receipt not sent',
            { vendorSubmissionId },
          );
          return Promise.resolve();
        })();

    await Promise.allSettled([adminNoticePromise, vendorReceiptPromise]);
  }
  const exceptionToSend = exceptionNotice;
  if (exceptionToSend) {
    await deliverConfirmationEmailAfterCommit(
      () =>
        withTimeout(
          sendVendorPaymentAdminNoticeEmail({
            env: exceptionToSend.env,
            businessName: exceptionToSend.businessName,
            contactPersonName: exceptionToSend.contactPersonName,
            standOrderRef: exceptionToSend.standOrderRef,
            reviewUrl: `${mailOriginsFor(exceptionToSend.env).saoc}/admin/vendors`,
            exception: exceptionToSend.kind,
            gatewayPaymentId: exceptionToSend.gatewayPaymentId,
            grossAmountCents: exceptionToSend.grossAmountCents,
            gatewayName: GATEWAY_DISPLAY_NAMES[paymentProvider.id] ?? null,
          }),
          EMAIL_SEND_TIMEOUT_MS,
        ),
      (error) => {
        console.error(
          '[vendors/stand-payment] Payment exception admin notice failed (non-fatal):',
          error instanceof Error ? redactEmailAddresses(error.message) : 'unknown error',
        );
      },
    );
  }
  await listingPromise;

  return acknowledge();
}
