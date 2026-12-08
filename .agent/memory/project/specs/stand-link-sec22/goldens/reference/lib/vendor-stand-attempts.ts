/**
 * REFERENCE (spec stand-link-sec22, D3 and D6; amended for QA r1 of PR #379). New pure module: what happens to a payment
 * attempt when a re-initiate replaces it, and what a gateway-confirmed 'paid' notification does
 * to a stand order. No Firestore, no clock, no network: the caller passes everything in.
 *
 * Money rule: a paid notification that the gateway confirms is real money. It either settles the
 * stand (exactly one settlement per order) or is recorded on the order as a payment exception
 * and emailed to the admin, once per gateway payment. It is never dropped silently. Refunds stay
 * manual.
 */
import { createHash } from 'node:crypto';

import { envOfPaymentRecord } from '@/lib/deploy-env';
import { PENDING_PAYMENT_HOLD_MINUTES, isPendingPaymentHoldActive } from '@/lib/payments/pending-hold';
import type { StandOrderOutcome } from '@/lib/stand-order-standing';
import { vendorStandOrderAmountMatches } from '@/lib/vendor-stand-order-amount';

/** Attempts kept for late settlement. An attempt that could still be paid is never pushed out:
 *  when the ledger is full of those, the re-initiate is refused instead (carryForwardOnReinitiate). */
export const STAND_ATTEMPT_LEDGER_CAP = 20;
/** How long after it was created a superseded attempt may still be paid: the gateway clearing
 *  window, the same 72 h budget as the gateway-Pending hold (lib/payments/pending-hold.ts). */
export const STAND_ATTEMPT_PAYABLE_MINUTES = PENDING_PAYMENT_HOLD_MINUTES;
/** Exceptions kept in full per order. Past the cap a payment is still kept, as a dedupe key and
 *  a count in paymentExceptionsOverflow, and its admin email still goes, once. */
export const STAND_PAYMENT_EXCEPTIONS_CAP = 50;
/** Dedupe keys kept in the overflow (64 hex characters each, about 350 KB at the cap, well under
 *  Firestore's 1 MiB document limit). Past it the count still rises and the admin is still
 *  emailed, but a gateway retry of that payment can no longer be recognised. */
export const STAND_PAYMENT_OVERFLOW_KEYS_CAP = 5000;

const MS_PER_MINUTE = 60_000;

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
  /** A Date when built, a Firestore Timestamp once read back. */
  supersededAt: unknown;
  /** The gateway-Pending marker reported for this attempt after it was superseded, or null. */
  gatewayPending: unknown;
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

/** Confirmed exceptions past STAND_PAYMENT_EXCEPTIONS_CAP: how many, and their dedupe keys. */
export interface StandPaymentExceptionOverflow {
  count: number;
  keys: string[];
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

function millisOf(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value !== 'object' || value === null) return null;
  const toMillis = (value as { toMillis?: unknown }).toMillis;
  if (typeof toMillis !== 'function') return null;
  const millis: unknown = toMillis.call(value);
  return typeof millis === 'number' && Number.isFinite(millis) ? millis : null;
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

/** The overflow as stored, or an empty one. Malformed parts read as empty, never as a throw. */
export function readStandPaymentExceptionOverflow(value: unknown): StandPaymentExceptionOverflow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { count: 0, keys: [] };
  const raw = value as OrderDoc;
  const keys = Array.isArray(raw.keys) ? raw.keys.filter(nonEmptyString) : [];
  const count = typeof raw.count === 'number' && Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 0;
  return { count: Math.max(count, keys.length), keys };
}

/**
 * A ledger entry as it is written back: every field present, never undefined. An entry read from
 * an older or hand-edited document can lack optional fields; Firestore refuses an undefined value.
 * A missing stamp is stored as true (missing means beta); a present malformed one is kept as is,
 * so verification still refuses it.
 */
export function ledgerEntryForWrite(entry: SupersededStandAttempt): SupersededStandAttempt {
  return {
    attemptId: entry.attemptId,
    amount: finiteOrNull(entry.amount),
    expectedGatewayAmount: finiteOrNull(entry.expectedGatewayAmount),
    boothSize: boothOrNull(entry.boothSize),
    tier: typeof entry.tier === 'string' ? entry.tier : null,
    gateway: typeof entry.gateway === 'string' ? entry.gateway : null,
    issuedInTestMode: entry.issuedInTestMode ?? true,
    createdAt: entry.createdAt ?? null,
    supersededAt: entry.supersededAt ?? null,
    gatewayPending: entry.gatewayPending ?? null,
  };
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
    gatewayPending: order.gatewayPending ?? null,
  };
}

/**
 * True while a superseded attempt could still be paid: a gateway-Pending marker reported for it is
 * inside its hold, or it was created less than STAND_ATTEMPT_PAYABLE_MINUTES ago (createdAt, else
 * supersededAt). An entry whose age cannot be read counts as payable: it is never evicted.
 */
export function isStandAttemptStillPayable(entry: SupersededStandAttempt, now: Date): boolean {
  if (isPendingPaymentHoldActive(entry.gatewayPending, now)) return true;
  const started = millisOf(entry.createdAt) ?? millisOf(entry.supersededAt);
  if (started === null) return true;
  return now.getTime() - started < STAND_ATTEMPT_PAYABLE_MINUTES * MS_PER_MINUTE;
}

/** Drops the oldest entries that can no longer be paid until the ledger fits the cap; null when
 *  only payable entries are left and it still does not fit. */
function fitLedger(ledger: SupersededStandAttempt[], now: Date): SupersededStandAttempt[] | null {
  let excess = ledger.length - STAND_ATTEMPT_LEDGER_CAP;
  if (excess <= 0) return ledger;
  const kept: SupersededStandAttempt[] = [];
  for (const entry of ledger) {
    if (excess > 0 && !isStandAttemptStillPayable(entry, now)) {
      excess -= 1;
      continue;
    }
    kept.push(entry);
  }
  return excess > 0 ? null : kept;
}

/** Statuses whose attempt is over at the gateway: never carried into the ledger. */
const CLOSED_ATTEMPT_STATUSES: ReadonlySet<unknown> = new Set(['failed', 'cancelled']);

export type StandCarryForward =
  | {
      ok: true;
      supersededAttempts: SupersededStandAttempt[];
      paymentExceptions: StandPaymentException[];
      paymentExceptionsOverflow: StandPaymentExceptionOverflow | null;
    }
  | { ok: false; reason: 'ledger-full' };

/**
 * What initiate's transaction writes into its `.set()` so the overwrite never loses the ledger or
 * the recorded exceptions. 'none' and 'absent' (a beta order replaced by a live one) start empty.
 * 'own-replaceable' carries everything forward and appends the replaced attempt, newest last,
 * unless the gateway already reported it failed or cancelled. Only attempts that can no longer be
 * paid are ever dropped to fit the cap; if that is not enough the result is 'ledger-full' and the
 * caller refuses the re-initiate. Any refusing outcome is a caller bug and throws.
 */
export function carryForwardOnReinitiate(input: {
  outcome: StandOrderOutcome;
  previous: OrderDoc | undefined;
  now: Date;
}): StandCarryForward {
  if (input.outcome === 'none' || input.outcome === 'absent') {
    return { ok: true, supersededAttempts: [], paymentExceptions: [], paymentExceptionsOverflow: null };
  }
  if (input.outcome !== 'own-replaceable') {
    throw new Error(`carryForwardOnReinitiate: outcome ${input.outcome} must not write`);
  }
  const ledger = readLedger(input.previous?.supersededAttempts);
  const replaced = CLOSED_ATTEMPT_STATUSES.has(input.previous?.status)
    ? null
    : attemptEntryFromOrder(input.previous, input.now);
  const next = replaced
    ? [...ledger.filter((entry) => entry.attemptId !== replaced.attemptId), replaced]
    : ledger;
  const fitted = fitLedger(next, input.now);
  if (fitted === null) return { ok: false, reason: 'ledger-full' };
  const overflowValue = input.previous?.paymentExceptionsOverflow;
  const overflow = overflowValue == null ? null : readStandPaymentExceptionOverflow(overflowValue);
  return {
    ok: true,
    supersededAttempts: fitted.map(ledgerEntryForWrite),
    paymentExceptions: readExceptions(input.previous?.paymentExceptions),
    paymentExceptionsOverflow: overflow,
  };
}

/**
 * The ledger after a gateway-Pending report for a superseded attempt: that entry carries the
 * marker, so it counts as payable for the whole hold and is never evicted while the bank may
 * still pay it. Null when the attempt is not in the ledger.
 */
export function markSupersededAttemptPending(
  ledgerValue: unknown,
  attemptId: string,
  marker: { rawStatus: string | null; attemptId: string; at: unknown },
): SupersededStandAttempt[] | null {
  const ledger = readLedger(ledgerValue);
  if (!ledger.some((entry) => entry.attemptId === attemptId)) return null;
  return ledger.map((entry) =>
    ledgerEntryForWrite(entry.attemptId === attemptId ? { ...entry, gatewayPending: marker } : entry),
  );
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
 * (before any confirm call, to decide whether confirming is worth it) and again inside the write
 * transaction, where actOnConfirmedStandPayment turns the fresh answer into a write.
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

/** True when two decisions are the same; the handler logs when the pre-read and the transaction
 *  disagree (the order changed while the gateway was confirming). */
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

export type ConfirmedStandPaymentAction =
  | { action: 'skip' }
  | { action: 'settle'; source: 'current' }
  | { action: 'settle'; source: 'superseded'; entry: SupersededStandAttempt }
  | { action: 'record'; kind: StandPaymentExceptionKind };

/**
 * What the write transaction does with a payment the gateway has CONFIRMED, given the decision on
 * the order as it is now (which may differ from the pre-read: a re-initiate, another settlement or
 * a new exception can land while the gateway confirms). It always acts on that fresh decision:
 *   settle / record          -> as decided
 *   replay                   -> skip ONLY when this exact gateway payment id settled the stand;
 *                               otherwise a different payment did, so record a duplicate
 *   ignore (guard tripped)   -> the money is real: record it (duplicate on a paid stand, else
 *                               unmatched). The guards decide what settles, never what is dropped.
 * The caller dedupes a record against what is already stored (appendStandPaymentException).
 */
export function actOnConfirmedStandPayment(input: {
  decision: StandPaidDecision;
  order: OrderDoc | undefined;
  facts: PaidNotificationFacts;
}): ConfirmedStandPaymentAction {
  const { decision, order, facts } = input;
  if (decision.action === 'settle' || decision.action === 'record') return decision;
  if (decision.action === 'replay') {
    const stored = order?.gatewayPaymentId;
    const settledBy = nonEmptyString(stored) ? stored : null;
    const thisPayment = nonEmptyString(facts.gatewayPaymentId) ? facts.gatewayPaymentId : null;
    if (settledBy === thisPayment) return { action: 'skip' };
    return { action: 'record', kind: 'duplicate' };
  }
  return { action: 'record', kind: order?.status === 'paid' ? 'duplicate' : 'unmatched' };
}

/**
 * The update that settles an order from a superseded attempt ("adoption"). The order takes that
 * attempt's own terms (what the vendor actually paid for), the attempt leaves the ledger, and the
 * attempt it replaces as current goes into the ledger, so a later payment for it is recognised as
 * a duplicate. Every optional field is coalesced to null: no undefined value anywhere.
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
  const terms = ledgerEntryForWrite(input.entry);
  return {
    status: 'paid',
    paidAt: input.paidAt ?? null,
    gatewayPaymentId: input.gatewayPaymentId ?? null,
    attemptId: terms.attemptId,
    amount: terms.amount,
    expectedGatewayAmount: terms.expectedGatewayAmount,
    boothSize: terms.boothSize,
    tier: terms.tier,
    gateway: terms.gateway,
    gatewayPending: null,
    settledFromEarlierAttempt: true,
    // A paid order is never re-initiated, so nothing more is ever added: keep every entry.
    supersededAttempts: nextLedger.map(ledgerEntryForWrite),
  };
}

function sameException(a: StandPaymentException, b: StandPaymentException): boolean {
  if (a.provider !== b.provider) return false;
  if (nonEmptyString(a.gatewayPaymentId) || nonEmptyString(b.gatewayPaymentId)) {
    return a.gatewayPaymentId === b.gatewayPaymentId;
  }
  return a.attemptId === b.attemptId && a.grossAmountCents === b.grossAmountCents;
}

/** The overflow dedupe key: same identity rule as sameException (provider plus gateway payment id,
 *  or provider, attempt and amount when there is no id), hashed to a fixed 64 characters. */
export function standPaymentExceptionKey(entry: StandPaymentException): string {
  const identity = nonEmptyString(entry.gatewayPaymentId)
    ? ['id', entry.provider, entry.gatewayPaymentId]
    : ['attempt', entry.provider, entry.attemptId ?? '', String(entry.grossAmountCents)];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/** True when this payment is already recorded, in the list or in the overflow: the pre-read uses
 *  it to skip a confirm call on a gateway retry of a notification we already recorded. */
export function isStandPaymentExceptionRecorded(
  existing: unknown,
  entry: StandPaymentException,
  overflowValue?: unknown,
): boolean {
  if (readExceptions(existing).some((e) => sameException(e, entry))) return true;
  return readStandPaymentExceptionOverflow(overflowValue).keys.includes(standPaymentExceptionKey(entry));
}

export type StandPaymentExceptionAppend =
  | { outcome: 'added'; exceptions: StandPaymentException[] }
  | { outcome: 'already-recorded' }
  | { outcome: 'overflow'; overflow: StandPaymentExceptionOverflow; keyStored: boolean };

/**
 * Records a confirmed exception. Never drops it: below the cap it joins the list; at the cap it is
 * counted in the overflow with its dedupe key (so a gateway retry is recognised and emailed only
 * once). Only past STAND_PAYMENT_OVERFLOW_KEYS_CAP is the key not stored (keyStored false).
 */
export function appendStandPaymentException(
  existing: unknown,
  entry: StandPaymentException,
  overflowValue?: unknown,
): StandPaymentExceptionAppend {
  if (isStandPaymentExceptionRecorded(existing, entry, overflowValue)) return { outcome: 'already-recorded' };
  const current = readExceptions(existing);
  if (current.length < STAND_PAYMENT_EXCEPTIONS_CAP) return { outcome: 'added', exceptions: [...current, entry] };
  const overflow = readStandPaymentExceptionOverflow(overflowValue);
  const keyStored = overflow.keys.length < STAND_PAYMENT_OVERFLOW_KEYS_CAP;
  return {
    outcome: 'overflow',
    overflow: {
      count: overflow.count + 1,
      keys: keyStored ? [...overflow.keys, standPaymentExceptionKey(entry)] : overflow.keys,
    },
    keyStored,
  };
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
