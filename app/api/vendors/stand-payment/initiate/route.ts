import { getSecret } from '@/lib/secrets';
import { randomBytes } from 'node:crypto';

import { NextRequest, NextResponse } from 'next/server';
import { readJsonBodyWithinLimit } from '@/lib/request-guards';
import { rateLimitKeyOrUnknown } from '@/lib/client-ip';
import { consumeRateLimit } from '@/lib/newsletter-rate-limit';
import { createAttemptStore, scopeAttemptsToRequest } from '@/lib/newsletter-rate-store';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { VENDOR_SUBMISSIONS_COLLECTION } from '@/lib/vendor-submissions';
import {
  VENDOR_STAND_ORDERS_COLLECTION,
  buildVendorStandOrderRef,
  buildVendorStandOrderReference,
} from '@/lib/vendor-stand-orders';
import { deriveVendorStandEarlyBirdCutoffIso } from '@/lib/vendor-stand-pricing';
import {
  VENDOR_STAND_PRICE_CHANGED_CODE,
  buildVendorStandPriceQuotes,
} from '@/lib/vendor-stand-price-quote';
import { resolveVendorOrderCharge } from '@/lib/vendor-order-charge';
import type { VendorOrderLine } from '@/lib/vendor-order-pricing';
import { verifyVendorStandPaymentToken } from '@/lib/vendor-stand-payment-token';
import { decideStandLinkUse } from '@/lib/vendor-stand-payment-link';
import { carryForwardOnReinitiate } from '@/lib/vendor-stand-attempts';
import { resolveProvider } from '@/lib/payments';
import { PENDING_NOTICE_BODY } from '@/lib/payments/pending-hold';
import { PAYFAST_FIELD_MAX_LENGTH, clampToMaxLength } from '@/lib/payments/gateway-field-limits';
import { buildVendorStandReturnUrl } from '@/lib/vendor-stand-return';
import { resolveGatewayForMode } from '@/lib/payments/active-gateway';
import {
  isOzowSandboxTestModeEnabled,
  resolveExpectedGatewayAmount,
  resolveOzowInitiateAmount,
} from '@/lib/ozow-sandbox-test-mode';
import { resolveShowWindowLookup } from '@/lib/show-window-lookup';
import {
  envOfPaymentRecord,
  formRecordVisibleIn,
  issuedInTestModeFor,
  originsFor,
  sandboxAmountOverrideAllowed,
} from '@/lib/deploy-env';
import { currentPaymentMode, requestHostContext } from '@/lib/request-deploy-env';
import {
  decideStandOrderOutcome,
  type StandOrderOutcome,
  type StoredStandOrder,
} from '@/lib/stand-order-standing';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';

/**
 * POST /api/vendors/stand-payment/initiate, body { token, boothSize } (mission
 * vendor-gated-registration-flow, M3/F30). See
 * contracts/golden/vendor-gated-registration-flow-m3/README.md "Initiate -- server-derived
 * amount, transactional idempotency" for the full decision record and step ordering, which is
 * load-bearing and must not be reordered.
 *
 * `amount` is ALWAYS resolveVendorOrderCharge()'s return: the whole registered order (stand plus
 * tables plus chairs) priced from the STORED submission. The request body's boothSize is read
 * only for a legacy record with no stored size, and is never itself trusted as a price. The
 * body's `expectedAmountCents` (the total the page displayed) is only COMPARED with the
 * server's total and never charged: a mismatch or absence is refused with 409 before any write.
 * Any other client-sent amount/price/zar field is ignored (same posture as the ticket checkout
 * route ignoring a client-sent providerId).
 */
const GENERIC_TOKEN_MESSAGE = 'This payment link is no longer valid.';
const ALREADY_PAID_MESSAGE = 'This stand has already been paid for.';
const ORDER_REFUSED_MESSAGE = 'Please contact SAOC about your stand order.';
const PRICING_NOT_CONFIRMED_MESSAGE =
  'Stand pricing has not yet been confirmed by the Show Organising Committee. Payment is not available yet.';
const GATEWAY_NOT_CONFIGURED_MESSAGE = 'Payment gateway is not configured. Please try again later.';

/** Each provider's own NotifyUrl path for THIS payment surface -- deliberately distinct from
 *  the ticket checkout route's own NOTIFY_PATH_BY_PROVIDER_ID, since a stand-order settlement
 *  and a ticket settlement are different collections with different notification handlers. */
const NOTIFY_PATH_BY_PROVIDER_ID: Readonly<Record<string, string>> = {
  payfast: '/api/vendors/stand-payment/payfast-itn',
  ozow: '/api/vendors/stand-payment/ozow-itn',
};

/** One PII-free warning so the owner can find a stand order with a malformed stamp. Logging only:
 *  the refusal itself comes from decideStandOrderOutcome, never from this check. */
function warnIfMalformedStandOrderStamp(
  vendorSubmissionId: string,
  order: StoredStandOrder | undefined,
): void {
  if (order && envOfPaymentRecord(order.issuedInTestMode) === 'unknown') {
    console.warn(
      '[vendors/stand-payment/initiate] Stand order has a malformed environment stamp; refused.',
      { vendorSubmissionId },
    );
  }
}

/**
 * The ONE mapping from a stand-order outcome to a refusal, used before and inside the transaction
 * so the two can never differ. 'not-yours' is always the generic 403, whatever the foreign
 * order's status. Wording gap (spec F4, "Stand orders"): no sentence exists for "this stand is
 * being paid in the other environment"; the existing generic refusal is reused.
 */
function standOrderRefusal(outcome: StandOrderOutcome): NextResponse | null {
  switch (outcome) {
    case 'not-yours':
      return genericTokenRefusal();
    case 'own-paid':
      return NextResponse.json({ error: ALREADY_PAID_MESSAGE }, { status: 409 });
    case 'own-pending-hold':
    case 'own-attempt-in-flight':
      return NextResponse.json({ error: PENDING_NOTICE_BODY }, { status: 409 });
    default:
      return null;
  }
}

function genericTokenRefusal(): NextResponse {
  return NextResponse.json({ error: GENERIC_TOKEN_MESSAGE }, { status: 403 });
}

interface InitiateRequestBody {
  token?: unknown;
  boothSize?: unknown;
  expectedAmountCents?: unknown;
}

/** True only when the client echoed exactly the current order total, in integer cents. */
function isExpectedTotalCurrent(expectedAmountCents: unknown, totalCents: number): boolean {
  return typeof expectedAmountCents === 'number' && expectedAmountCents === totalCents;
}

/** The lines the page shows and the stand order records: no labels, integer cents. */
function orderLinesForRecord(lines: readonly VendorOrderLine[]) {
  return lines.map((line) => ({
    key: line.key,
    quantity: line.quantity,
    unitAmountCents: line.unitAmountCents,
    lineAmountCents: line.lineAmountCents,
  }));
}

// Cap on the request body, counted as it streams in (the Content-Length header is not trusted).
const MAX_BODY_BYTES = 4096;

// SEC-22 (part): per-client limiter, matched to the ticket checkout route (10 attempts per 10
// minutes per key, same in-memory store, same key helper, same 429 body). Like checkout it runs
// first, before the body is read: an over-limit request does no body read, no token check and no
// Firestore read. The 429 message is reused verbatim from app/api/tickets/checkout/route.ts.
const INITIATE_RATE_LIMIT_MAX_ATTEMPTS = 10;
const INITIATE_RATE_LIMIT_WINDOW_MS = 10 * 60_000;

const initiateAttempts = createAttemptStore(INITIATE_RATE_LIMIT_WINDOW_MS);

export async function POST(request: NextRequest): Promise<NextResponse> {
  const ip = rateLimitKeyOrUnknown(request.headers, 'vendor-stand-initiate');
  const limit = consumeRateLimit(
    { now: new Date(), ...scopeAttemptsToRequest(initiateAttempts) },
    `vendor-stand-initiate:${ip}`,
    INITIATE_RATE_LIMIT_MAX_ATTEMPTS,
    INITIATE_RATE_LIMIT_WINDOW_MS,
  );
  if (!limit.allowed) {
    return NextResponse.json(
      { error: 'Too many attempts. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(limit.retryAfterSeconds) } },
    );
  }

  const parsed = await readJsonBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!parsed.ok) {
    return parsed.reason === 'too-large'
      ? NextResponse.json({ error: 'Request body too large.' }, { status: 413 })
      : NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }
  // Untrusted JSON: the typeof/token checks directly below validate the shape before use.
  const body = parsed.value as InitiateRequestBody;

  if (typeof body !== 'object' || body === null || typeof body.token !== 'string' || !body.token) {
    return genericTokenRefusal();
  }

  const secret = getSecret('VENDOR_STAND_PAYMENT_TOKEN_SECRET');
  if (!secret) {
    console.error(
      '[vendors/stand-payment/initiate] VENDOR_STAND_PAYMENT_TOKEN_SECRET is unset; refusing all stand payments.',
    );
    return genericTokenRefusal();
  }

  const now = new Date();
  const verification = verifyVendorStandPaymentToken({ token: body.token, secret, now });
  if (!verification.ok) {
    return genericTokenRefusal();
  }

  const vendorSubmissionId = verification.vendorSubmissionId;

  const db = getFirestore(initAdmin());
  const submissionRef = db.collection(VENDOR_SUBMISSIONS_COLLECTION).doc(vendorSubmissionId);
  const submissionSnapshot = await submissionRef.get();
  if (!submissionSnapshot.exists) {
    return genericTokenRefusal();
  }
  const submissionData = submissionSnapshot.data() ?? {};
  // Re-checked fresh here, never trusting a state snapshot implied by the token being
  // cryptographically valid -- see the golden's "Token mechanism".
  if (submissionData.status !== 'approved') {
    return genericTokenRefusal();
  }

  const standOrderRef = db.collection(VENDOR_STAND_ORDERS_COLLECTION).doc(vendorSubmissionId);

  // live-beta-split F4: mode from the request environment and the launch flag. 'off' refuses
  // before any stand-order read or write; live with the flag unset never falls back to sandbox.
  const { env } = await requestHostContext();
  const paymentMode = currentPaymentMode(env);
  if (paymentMode === 'off') {
    console.error('[vendors/stand-payment/initiate] Payments are off for this environment.', { env });
    return NextResponse.json({ error: GATEWAY_NOT_CONFIGURED_MESSAGE }, { status: 500 });
  }
  const orderOrigins = originsFor(paymentMode === 'live' ? 'live' : 'beta');
  // Split F5: a submission stamped for the other environment is nobody's here, the same generic
  // refusal as a missing one. Decided from the SAME environment the payment mode came from, and
  // only after the payment-mode refusal above so that refusal keeps its own answer.
  if (!formRecordVisibleIn(env, submissionData.deployEnv)) {
    return genericTokenRefusal();
  }
  // SEC-22 (D1): only the newest, unrevoked link works. No record = a link emailed before link
  // tracking (accepted). Superseded, revoked and malformed records get the same generic refusal.
  if (!decideStandLinkUse({ tokenNonce: verification.nonce, record: submissionData.standPaymentLink }).ok) {
    return genericTokenRefusal();
  }

  // Also refused with the SAME generic message the "not approved" case uses would blur two
  // distinct failure classes together -- A62 requires the "already paid" refusal to be
  // diagnosably distinct, so this check gets its own message below rather than folding into
  // genericTokenRefusal().
  const existingOrderSnapshot = await standOrderRef.get();
  const existingOrder = existingOrderSnapshot.exists ? existingOrderSnapshot.data() : undefined;
  // F31 -- a gateway-pending attempt inside its hold window is refused (see decideStandOrderOutcome).
  const earlyRefusal = standOrderRefusal(decideStandOrderOutcome(paymentMode, existingOrder, now));
  if (earlyRefusal) {
    warnIfMalformedStandOrderStamp(vendorSubmissionId, existingOrder);
    return earlyRefusal;
  }

  // Cutoff is derived fresh, server-side, from the active show's real Sanity-published start
  // date -- never a client-supplied value, never a hardcoded literal. See
  // contracts/golden/vendor-stand-early-bird-pricing/README.md "Where showStartDate comes
  // from". `now` is the SAME identifier already derived from `new Date()` above for
  // token-expiry verification -- never a second clock read.
  const lookupShowWindow = await resolveShowWindowLookup(NATIONAL_SHOW_ID, now);
  const showWindow = lookupShowWindow(NATIONAL_SHOW_ID);
  const cutoffIso = showWindow ? deriveVendorStandEarlyBirdCutoffIso(showWindow.startDate) : null;

  // The ONLY source of `amount` in this route: the registered order, priced from the stored
  // submission. Refuses BEFORE any Firestore write or gateway call when the cutoff cannot be
  // derived (no active show configured), when a legacy record has no size and the body gave none,
  // or when the stored counts are invalid -- the order is never guessed.
  const charge = resolveVendorOrderCharge({
    submission: submissionData,
    requestedBoothSize: body.boothSize,
    now,
    cutoffIso,
  });
  if (!charge.ok) {
    if (charge.reason === 'not-configured') {
      console.error(
        '[vendors/stand-payment/initiate] Stand pricing is not yet configured; refusing before any write.',
      );
      return NextResponse.json({ error: PRICING_NOT_CONFIRMED_MESSAGE }, { status: 503 });
    }
    console.warn('[vendors/stand-payment/initiate] Stand order refused.', {
      vendorSubmissionId,
      reason: charge.reason,
    });
    return NextResponse.json({ error: ORDER_REFUSED_MESSAGE }, { status: 400 });
  }
  const { amount, tier, boothSize, tableCount, chairCount } = charge;
  const orderLines = orderLinesForRecord(charge.lines);

  // The vendor must pay exactly the total the page showed them. The page sent that figure back
  // as expectedAmountCents; it is only ever COMPARED, never used as the charge (the charge stays
  // `amount` above). If it differs (a price changed while the page was open, or the client sent
  // none), refuse here: no attempt id, no Firestore write, no gateway call, no redirect. The
  // refusal carries the current order and quotes so the form can show them. This runs on the real
  // total, BEFORE the Ozow Sandbox Test Mode substitution further down
  // (resolveExpectedGatewayAmount / resolveOzowInitiateAmount), so the R0.01 test charge can
  // never cause or mask a mismatch.
  if (!isExpectedTotalCurrent(body.expectedAmountCents, charge.totalCents)) {
    return NextResponse.json(
      {
        code: VENDOR_STAND_PRICE_CHANGED_CODE,
        order: { lines: charge.lines, totalCents: charge.totalCents },
        quotes: buildVendorStandPriceQuotes(now, cutoffIso),
      },
      { status: 409 },
    );
  }

  const activeGateway = await resolveGatewayForMode(paymentMode);
  if (!activeGateway) {
    console.error('[vendors/stand-payment/initiate] No active payment gateway is configured.');
    return NextResponse.json({ error: GATEWAY_NOT_CONFIGURED_MESSAGE }, { status: 500 });
  }
  const paymentProvider = resolveProvider(activeGateway, paymentMode);
  if (!paymentProvider) {
    console.error('[vendors/stand-payment/initiate] Active gateway id does not resolve to a provider.');
    return NextResponse.json({ error: GATEWAY_NOT_CONFIGURED_MESSAGE }, { status: 500 });
  }

  let readiness;
  try {
    readiness = paymentProvider.readiness('initiate');
  } catch (error) {
    console.error('[vendors/stand-payment/initiate] Payment provider readiness probe threw:', error);
    readiness = { ready: false as const, reason: 'not-configured' as const, missing: [] as string[] };
  }
  if (!readiness.ready) {
    console.error('[vendors/stand-payment/initiate] Payment gateway is not configured.', {
      reason: readiness.reason,
      missing: readiness.missing,
    });
    return NextResponse.json({ error: GATEWAY_NOT_CONFIGURED_MESSAGE }, { status: 500 });
  }

  const standOrderRefValue = buildVendorStandOrderRef(vendorSubmissionId);
  // F3 (vendor-stand-payment-confirm-gate) -- a fresh, unguessable id minted per payment
  // attempt (never reused across re-initiates), stored on the order doc AND threaded through
  // the reference handed to the gateway (buildVendorStandOrderReference below), so the
  // settlement handler can tell this attempt apart from an earlier, abandoned one for the same
  // vendor submission. See the golden README's "F3" for the full decision record.
  //
  // F7 (vendor-stand-payment-confirm-gate) -- 16 hex characters (64 bits) of cryptographically
  // random entropy, NOT a truncated crypto.randomUUID() (a v4 UUID string's fixed version/
  // variant nibbles mean a naive substring slices across them, silently reducing real entropy
  // below the character count). The full reference (VSO- + 20-char Firestore auto id + :: +
  // this 16-char correlator = 42 chars) must stay within Ozow's documented 50-char
  // TransactionReference cap with margin (A13 requires <=45 total) -- see the golden README's
  // "F7" for why 64 bits is more than adequate here: this correlator only needs to distinguish
  // a handful of attempts on a SINGLE vendor submission, and it is not a secret or an
  // authentication token (F1's gateway confirm and provider signature verification are what
  // authenticate a notification), so collision probability at this project's realistic
  // concurrent-attempt volumes is negligible.
  const ATTEMPT_ID_ENTROPY_BYTES = 8;
  const attemptId = randomBytes(ATTEMPT_ID_ENTROPY_BYTES).toString('hex');
  const attemptReference = buildVendorStandOrderReference(vendorSubmissionId, attemptId);

  // F5 -- Ozow Sandbox Test Mode. The flag is read ONCE, here, before the transaction, so the
  // stored expectation and the amount sent to the gateway cannot disagree if the flag flips.
  // `null` (flag off, flag unreadable, or PayFast) leaves amount and guards unchanged.
  // live-beta-split F4: the R0.01 override is sandbox-only; on live the stored flag is not read.
  const ozowSandboxTestModeEnabled =
    sandboxAmountOverrideAllowed(paymentMode) && (await isOzowSandboxTestModeEnabled());
  const expectedGatewayAmount = resolveExpectedGatewayAmount(
    activeGateway,
    ozowSandboxTestModeEnabled,
  );
  // live-beta-split F4 -- the stamp is the mode: false on live, true in sandbox, fixed here at
  // creation and never recomputed. Written by the .set() below (create-or-overwrite), so a
  // re-initiate re-derives it for the CURRENT attempt. Always a boolean, never undefined.
  const issuedInTestMode = issuedInTestModeFor(paymentMode);

  // ONE Firestore transaction: re-read (a document that reached 'paid' between the earlier
  // read above and here must still be refused), then .set() -- create-or-overwrite -- never
  // .update(). A re-initiate before payment legitimately overwrites the prior pending attempt;
  // an already-'paid' order is refused and left completely unmodified.
  const transactionResult = await db.runTransaction(async (transaction) => {
    const orderSnapshot = await transaction.get(standOrderRef);
    // SEC-22: the submission is read again inside the transaction, so a revoke or a newer link
    // that commits while this request was pricing and probing the gateway refuses it here.
    const freshSubmission = await transaction.get(submissionRef);
    const freshSubmissionData = freshSubmission.exists ? (freshSubmission.data() ?? {}) : null;
    if (
      !freshSubmissionData ||
      freshSubmissionData.status !== 'approved' ||
      !decideStandLinkUse({ tokenNonce: verification.nonce, record: freshSubmissionData.standPaymentLink }).ok
    ) {
      return { ok: false as const, refusal: 'link' as const };
    }
    const order = orderSnapshot.exists ? orderSnapshot.data() : undefined;
    const outcome = decideStandOrderOutcome(paymentMode, order, now);
    if (standOrderRefusal(outcome)) {
      warnIfMalformedStandOrderStamp(vendorSubmissionId, order);
      return { ok: false as const, refusal: 'outcome' as const, outcome };
    }

    // SEC-22 (D3): the replaced attempt stays in the ledger so a late confirmed payment for it
    // still settles; recorded payment exceptions are carried over the overwrite. When the ledger
    // is full of attempts the bank could still pay, the re-initiate is refused, never evicted.
    const carried = carryForwardOnReinitiate({ outcome, previous: order, now });
    if (!carried.ok) {
      console.warn('[vendors/stand-payment/initiate] Attempt ledger is full of payable attempts; refused.', {
        vendorSubmissionId,
      });
      return { ok: false as const, refusal: 'ledger-full' as const };
    }
    transaction.set(standOrderRef, {
      id: vendorSubmissionId,
      vendorSubmissionId,
      businessName: submissionData.businessName ?? '',
      contactEmail: submissionData.contactEmail ?? '',
      boothSize,
      tableCount,
      chairCount,
      lines: orderLines,
      amount,
      expectedGatewayAmount,
      issuedInTestMode,
      tier,
      status: 'pending',
      gateway: activeGateway,
      gatewayPaymentId: null,
      standOrderRef: standOrderRefValue,
      attemptId,
      createdAt: Timestamp.now(),
      paidAt: null,
      failedAt: null,
      supersededAttempts: carried.supersededAttempts,
      paymentExceptions: carried.paymentExceptions,
      paymentExceptionsOverflow: carried.paymentExceptionsOverflow,
    });
    return { ok: true as const };
  });

  if (!transactionResult.ok) {
    if (transactionResult.refusal === 'ledger-full') {
      return NextResponse.json({ error: PENDING_NOTICE_BODY }, { status: 409 });
    }
    if (transactionResult.refusal === 'outcome') {
      return standOrderRefusal(transactionResult.outcome) ?? genericTokenRefusal();
    }
    return genericTokenRefusal();
  }

  const initiation = await paymentProvider.initiate({
    reference: attemptReference,
    amountFormatted: resolveOzowInitiateAmount(expectedGatewayAmount, amount.toFixed(2)),
    itemName: clampToMaxLength(
      `National Orchid Show — Vendor Stand (${submissionData.businessName ?? ''})`,
      PAYFAST_FIELD_MAX_LENGTH.item_name,
    ),
    returnUrl: buildVendorStandReturnUrl(orderOrigins.nos, attemptId),
    cancelUrl: buildVendorStandReturnUrl(orderOrigins.nos, attemptId),
    notifyUrl: `${orderOrigins.nos}${NOTIFY_PATH_BY_PROVIDER_ID[activeGateway]}`,
  });

  if (!initiation.ok) {
    const refusal: 'not-configured' = initiation.reason;
    console.error('[vendors/stand-payment/initiate] Payment provider refused the hand-off', {
      standOrderRef: standOrderRefValue,
      reason: refusal,
    });
    return NextResponse.json({ error: GATEWAY_NOT_CONFIGURED_MESSAGE }, { status: 500 });
  }

  return NextResponse.json({
    processUrl: initiation.processUrl,
    fields: initiation.fields,
    amount: amount.toFixed(2),
    providerId: activeGateway,
  });
}
