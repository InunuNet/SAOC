/**
 * SEC-22 (D3 and D6). Pure module: what happens to a payment
 * attempt when a re-initiate replaces it, and what a gateway-confirmed 'paid' notification does
 * to a stand order. No Firestore, no clock, no network: the caller passes everything in.
 *
 * Money rule: a paid notification that the gateway confirms is real money. It either settles the
 * stand (exactly one settlement per order) or is recorded on the order as a payment exception
 * and emailed to the admin. It is never dropped silently. Refunds stay manual.
 */
import { envOfPaymentRecord } from '@/lib/deploy-env';
import type { StandOrderOutcome } from '@/lib/stand-order-standing';
import { vendorStandOrderAmountMatches } from '@/lib/vendor-stand-order-amount';

/** Attempts kept for late settlement. With the 30-minute in-flight window a vendor needs hours
 *  of retries to push one out; an attempt older than this still never loses money (it is recorded
 *  as an 'unmatched' exception), it just cannot settle the stand on its own. */
export const STAND_ATTEMPT_LEDGER_CAP = 20;
/** Exceptions kept per order. At the cap a new one is not stored, but its admin email still goes. */
export const STAND_PAYMENT_EXCEPTIONS_CAP = 50;

export interface SupersededStandAttempt {
  attemptId: string;
  amount: number | null;
  expectedGatewayAmount: number | null;
  boothSize: 1 | 2 | 3 | null;
  tier: string | null;
  gateway: string | null;
  /** Never null: missing on the replaced order means beta (envOfPaymentRecord), stored as true. */
  issuedInTestMode: boolean;
  createdAt: unknown;
  supersededAt: Date;
}

export type StandPaymentExceptionKind = 'duplicate' | 'unmatched';

export interface StandPaymentException {
  kind: StandPaymentExceptionKind;
  attemptId: string | null;
  gatewayPaymentId: string | null;
  grossAmountCents: number | null;
  provider: string;
  recordedAt: Date;
}

type OrderDoc = Record<string, unknown>;

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function boothOrNull(value: unknown): 1 | 2 | 3 | null {
  return value === 1 || value === 2 || value === 3 ? value : null;
}

function readLedger(value: unknown): SupersededStandAttempt[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is SupersededStandAttempt =>
      typeof entry === 'object' && entry !== null && nonEmptyString((entry as OrderDoc).attemptId),
  );
}

function readExceptions(value: unknown): StandPaymentException[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is StandPaymentException => typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  );
}

/** The ledger entry for the attempt an order currently holds, or null when it has no attemptId
 *  (a pre-attemptId legacy order: nothing to match a later notification against). */
export function attemptEntryFromOrder(order: OrderDoc | undefined, supersededAt: Date): SupersededStandAttempt | null {
  if (!order || !nonEmptyString(order.attemptId)) return null;
  return {
    attemptId: order.attemptId,
    amount: finiteOrNull(order.amount),
    expectedGatewayAmount: finiteOrNull(order.expectedGatewayAmount),
    boothSize: boothOrNull(order.boothSize),
    tier: typeof order.tier === 'string' ? order.tier : null,
    gateway: typeof order.gateway === 'string' ? order.gateway : null,
    issuedInTestMode: order.issuedInTestMode !== false,
    createdAt: order.createdAt ?? null,
    supersededAt,
  };
}

/**
 * The two arrays initiate's transaction writes into its `.set()` so the overwrite never loses
 * them. 'none' and 'absent' (a beta order replaced by a live one) start empty. 'own-replaceable'
 * carries both forward and appends the replaced attempt to the ledger, newest last, capped.
 * Any refusing outcome is a caller bug and throws.
 */
export function carryForwardOnReinitiate(input: {
  outcome: StandOrderOutcome;
  previous: OrderDoc | undefined;
  now: Date;
}): { supersededAttempts: SupersededStandAttempt[]; paymentExceptions: StandPaymentException[] } {
  if (input.outcome === 'none' || input.outcome === 'absent') {
    return { supersededAttempts: [], paymentExceptions: [] };
  }
  if (input.outcome !== 'own-replaceable') {
    throw new Error(`carryForwardOnReinitiate: outcome ${input.outcome} must not write`);
  }
  const ledger = readLedger(input.previous?.supersededAttempts);
  const replaced = attemptEntryFromOrder(input.previous, input.now);
  const next = replaced
    ? [...ledger.filter((entry) => entry.attemptId !== replaced.attemptId), replaced]
    : ledger;
  return {
    supersededAttempts: next.slice(-STAND_ATTEMPT_LEDGER_CAP),
    paymentExceptions: readExceptions(input.previous?.paymentExceptions),
  };
}

export type StandNotificationAttempt =
  | { kind: 'current' }
  | { kind: 'superseded'; entry: SupersededStandAttempt }
  | { kind: 'unknown' };

/**
 * Which attempt does a notification belong to? An order with no attemptId keeps the F3
 * migration carve-out (every notification is 'current'). Otherwise the parsed suffix must equal
 * the order's attemptId ('current') or a ledger entry's ('superseded'); anything else, a missing
 * suffix included, is 'unknown'.
 */
export function classifyStandNotificationAttempt(
  order: OrderDoc | undefined,
  notificationAttemptId: string | null,
): StandNotificationAttempt {
  if (!order) return { kind: 'unknown' };
  if (!nonEmptyString(order.attemptId)) return { kind: 'current' };
  if (notificationAttemptId === order.attemptId) return { kind: 'current' };
  if (nonEmptyString(notificationAttemptId)) {
    const entry = readLedger(order.supersededAttempts).find((e) => e.attemptId === notificationAttemptId);
    if (entry) return { kind: 'superseded', entry };
  }
  return { kind: 'unknown' };
}

/** The stamp whose key verifies the signature: the matched attempt's own. */
export function stampForVerification(order: OrderDoc | undefined, attempt: StandNotificationAttempt): unknown {
  return attempt.kind === 'superseded' ? attempt.entry.issuedInTestMode : order?.issuedInTestMode;
}

export interface PaidNotificationFacts {
  providerId: string;
  gatewayPaymentId: string | null;
  grossAmountCents: number | null;
}

export type StandPaidDecision =
  | { action: 'replay' }
  | { action: 'ignore'; reason: 'no-order' | 'gateway-mismatch' | 'amount-mismatch' }
  | { action: 'settle'; source: 'current' }
  | { action: 'settle'; source: 'superseded'; entry: SupersededStandAttempt }
  | { action: 'record'; kind: StandPaymentExceptionKind };

/**
 * One decision for a verified notification whose status maps to 'paid'. Runs on the pre-read
 * (before any confirm call) and again inside the write transaction; the write goes ahead only
 * when both answers are the same (sameStandPaidDecision).
 *
 * Order paid:
 *   current attempt, same gateway payment id (or either id missing) -> replay (no confirm, no write)
 *   anything else                                                    -> record duplicate
 * Order not paid (pending, failed, cancelled, anything):
 *   unknown attempt                          -> record unmatched
 *   attempt's gateway differs from provider  -> ignore (unchanged cross-gateway guard)
 *   current, amount differs                  -> ignore (unchanged amount guard)
 *   superseded, amount differs or env differs from the order's -> record unmatched
 *   otherwise                                -> settle (current, or the superseded entry)
 */
export function decideStandPaidNotification(input: {
  order: OrderDoc | undefined;
  attempt: StandNotificationAttempt;
  facts: PaidNotificationFacts;
}): StandPaidDecision {
  const { order, attempt, facts } = input;
  if (!order) return { action: 'ignore', reason: 'no-order' };

  if (order.status === 'paid') {
    const sameOrUnknownPayment =
      !nonEmptyString(facts.gatewayPaymentId) ||
      !nonEmptyString(order.gatewayPaymentId) ||
      facts.gatewayPaymentId === order.gatewayPaymentId;
    if (attempt.kind === 'current' && sameOrUnknownPayment) return { action: 'replay' };
    return { action: 'record', kind: 'duplicate' };
  }

  if (attempt.kind === 'unknown') return { action: 'record', kind: 'unmatched' };

  const terms: OrderDoc = attempt.kind === 'superseded' ? { ...attempt.entry } : order;
  if (terms.gateway !== facts.providerId) return { action: 'ignore', reason: 'gateway-mismatch' };

  const amountOk = vendorStandOrderAmountMatches(terms, facts.grossAmountCents);
  if (attempt.kind === 'current') {
    return amountOk ? { action: 'settle', source: 'current' } : { action: 'ignore', reason: 'amount-mismatch' };
  }
  const sameEnv = envOfPaymentRecord(attempt.entry.issuedInTestMode) === envOfPaymentRecord(order.issuedInTestMode);
  if (!amountOk || !sameEnv) return { action: 'record', kind: 'unmatched' };
  return { action: 'settle', source: 'superseded', entry: attempt.entry };
}

export function sameStandPaidDecision(a: StandPaidDecision, b: StandPaidDecision): boolean {
  if (a.action !== b.action) return false;
  if (a.action === 'ignore' && b.action === 'ignore') return a.reason === b.reason;
  if (a.action === 'record' && b.action === 'record') return a.kind === b.kind;
  if (a.action === 'settle' && b.action === 'settle') {
    if (a.source !== b.source) return false;
    if (a.source === 'superseded' && b.source === 'superseded') return a.entry.attemptId === b.entry.attemptId;
    return true;
  }
  return true;
}

/**
 * The update that settles an order from a superseded attempt ("adoption"). The order takes that
 * attempt's own terms (what the vendor actually paid for), the attempt leaves the ledger, and the
 * attempt it replaces as current goes into the ledger, so a later payment for it is recognised as
 * a duplicate. No undefined value anywhere.
 */
export function buildAdoptionPatch(input: {
  order: OrderDoc;
  entry: SupersededStandAttempt;
  gatewayPaymentId: string | null;
  paidAt: unknown;
  now: Date;
}): Record<string, unknown> {
  const ledger = readLedger(input.order.supersededAttempts).filter((e) => e.attemptId !== input.entry.attemptId);
  const replaced = attemptEntryFromOrder(input.order, input.now);
  const nextLedger = replaced ? [...ledger, replaced] : ledger;
  return {
    status: 'paid',
    paidAt: input.paidAt,
    gatewayPaymentId: input.gatewayPaymentId ?? null,
    attemptId: input.entry.attemptId,
    amount: input.entry.amount,
    expectedGatewayAmount: input.entry.expectedGatewayAmount,
    boothSize: input.entry.boothSize,
    tier: input.entry.tier,
    gateway: input.entry.gateway,
    gatewayPending: null,
    settledFromEarlierAttempt: true,
    supersededAttempts: nextLedger.slice(-STAND_ATTEMPT_LEDGER_CAP),
  };
}

function sameException(a: StandPaymentException, b: StandPaymentException): boolean {
  if (a.provider !== b.provider) return false;
  if (nonEmptyString(a.gatewayPaymentId) || nonEmptyString(b.gatewayPaymentId)) {
    return a.gatewayPaymentId === b.gatewayPaymentId;
  }
  return a.attemptId === b.attemptId && a.grossAmountCents === b.grossAmountCents;
}

/** True when this payment is already recorded: the pre-read uses it to skip a confirm call on a
 *  gateway retry of a notification we already recorded. */
export function isStandPaymentExceptionRecorded(existing: unknown, entry: StandPaymentException): boolean {
  return readExceptions(existing).some((e) => sameException(e, entry));
}

export function appendStandPaymentException(
  existing: unknown,
  entry: StandPaymentException,
): { outcome: 'added' | 'already-recorded' | 'full'; exceptions: StandPaymentException[] } {
  const current = readExceptions(existing);
  if (current.some((e) => sameException(e, entry))) return { outcome: 'already-recorded', exceptions: current };
  if (current.length >= STAND_PAYMENT_EXCEPTIONS_CAP) return { outcome: 'full', exceptions: current };
  return { outcome: 'added', exceptions: [...current, entry] };
}

export function buildStandPaymentException(input: {
  kind: StandPaymentExceptionKind;
  attemptId: string | null;
  facts: PaidNotificationFacts;
  recordedAt: Date;
}): StandPaymentException {
  return {
    kind: input.kind,
    attemptId: input.attemptId ?? null,
    gatewayPaymentId: nonEmptyString(input.facts.gatewayPaymentId) ? input.facts.gatewayPaymentId : null,
    grossAmountCents: finiteOrNull(input.facts.grossAmountCents),
    provider: input.facts.providerId,
    recordedAt: input.recordedAt,
  };
}
