import { createHash } from 'node:crypto';

import type { DeployEnv } from '@/lib/deploy-env';
import { builtInErrorLabel } from '@/lib/safe-log';

/**
 * Resend a ticket order's original confirmation email (post-golive-fixes-dec5 F12). One decision
 * table shared by the admin route (app/api/admin/tickets/resend) and the staff script
 * (scripts/ops/resend-receipt.mts). Pure: every boundary (Firestore, the mailer) is injected, so
 * the whole flow runs offline. The recipient is always the order's stored buyer address; nothing
 * in the request can name one. See docs/ticket-resend.md.
 */

/** Minimum gap between two claims on one order. */
export const RESEND_COOLDOWN_MS = 120_000;
/** Claims allowed per order for its lifetime. Raising it is a code change, never a request flag. */
export const RESEND_MAX_PER_ORDER = 5;
/** A send that outlives this is recorded as timed-out (it may still have delivered). */
export const RESEND_SEND_CAP_MS = 20_000;

const MS_PER_SECOND = 1000;
const KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const REQUEST_KEYS: ReadonlySet<string> = new Set([
  'bookingRef',
  'idempotencyKey',
  'confirmSent',
  'expectedFingerprint',
]);
const FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;
const PAID_STATUS = 'paid';
const KEY_HASH_SEPARATOR = ':';
/** The Ozow sandbox amount; an order carrying it is a test order. */
export const SANDBOX_AMOUNT = 0.01;
/** The gateway an admin-issued complimentary ticket carries (lib/comp-tickets.ts). */
export const COMP_GATEWAY = 'comp';
/** Ticket statuses that count as confirmed positions of an order. */
export const CONFIRMED_TICKET_STATUSES: ReadonlySet<string> = new Set(['paid', 'checked-in']);
/** receiptEmail.status of a mail that outlived its cap (lib/comp-receipt-record.ts). */
export const TIMED_OUT_RECEIPT_STATUS = 'timed_out';
const SENT_RECEIPT_STATUS = 'sent';

export type ResendOutcome = 'sent' | 'failed' | 'timed-out';
/** What an audit document stores: the outcome once finished, `claimed` while the send runs. */
export type ResendAuditOutcome = ResendOutcome | 'claimed';
export type OrderRealness = 'real' | 'test' | 'unknown';

export interface ResendRequest {
  bookingRef: string;
  idempotencyKey: string;
  confirmSent: boolean;
  /** What the admin saw (resendFingerprint); present only when the caller supplied it. */
  expectedFingerprint?: string;
}

export type ParsedResendRequest = { ok: true; request: ResendRequest } | { ok: false };

/**
 * Exactly {bookingRef, idempotencyKey, confirmSent?, expectedFingerprint?}; any other key (a
 * recipient included) is refused.
 */
export function parseResendRequest(body: unknown): ParsedResendRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false };
  const record = body as Record<string, unknown>; // a parsed JSON object, narrowed above
  if (Object.keys(record).some((key) => !REQUEST_KEYS.has(key))) return { ok: false };
  const { bookingRef, idempotencyKey, confirmSent, expectedFingerprint } = record;
  if (typeof bookingRef !== 'string' || bookingRef.trim() === '') return { ok: false };
  if (typeof idempotencyKey !== 'string' || !KEY_PATTERN.test(idempotencyKey)) return { ok: false };
  if (confirmSent !== undefined && typeof confirmSent !== 'boolean') return { ok: false };
  if (
    expectedFingerprint !== undefined &&
    (typeof expectedFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(expectedFingerprint))
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    request: {
      bookingRef: bookingRef.trim(),
      idempotencyKey,
      confirmSent: confirmSent === true,
      ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
    },
  };
}

/**
 * Real only when positively flagged real with no sandbox amount; test when flagged test or the
 * sandbox amount is present; anything else is unknown. Fails closed.
 */
export function classifyOrderRealness(orderData: {
  issuedInTestMode?: unknown;
  expectedGatewayAmount?: unknown;
}): OrderRealness {
  if (orderData.issuedInTestMode === true || orderData.expectedGatewayAmount === SANDBOX_AMOUNT) {
    return 'test';
  }
  return orderData.issuedInTestMode === false ? 'real' : 'unknown';
}

export interface ResendFacts {
  status: string;
  realness: OrderRealness;
  buyerEmail: string;
  /** receiptEmail.status: 'sent', 'failed', 'timed_out' or null when unrecorded. */
  receiptStatus: string | null;
  ticketCount: number;
  claimCount: number;
  lastClaimAtMs: number | null;
}

export type ResendRefusalCode =
  | 'wrong-environment'
  | 'not-paid'
  | 'no-tickets'
  | 'limit-reached'
  | 'cooldown'
  | 'confirm-needed'
  | 'order-changed';

export type ResendDecision =
  | { kind: 'send' }
  | { kind: 'replay'; outcome: ResendAuditOutcome }
  | { kind: 'refuse'; code: ResendRefusalCode; status: number; retryAfterSeconds?: number };

const STATUS_CONFLICT = 409;
const STATUS_TOO_MANY = 429;

function refuse(code: ResendRefusalCode, status: number, retryAfterSeconds?: number): ResendDecision {
  return retryAfterSeconds === undefined
    ? { kind: 'refuse', code, status }
    : { kind: 'refuse', code, status, retryAfterSeconds };
}

/** A real order is resent from live only; a test order from beta or local only; the rest never. */
function environmentAllows(env: DeployEnv, realness: OrderRealness): boolean {
  if (realness === 'real') return env === 'live';
  if (realness === 'test') return env === 'beta' || env === 'local';
  return false;
}

/**
 * Order of rules: replay, environment, paid, tickets, limit, cooldown, confirm. A claim exactly
 * RESEND_COOLDOWN_MS after the last is allowed.
 */
export function decideResend(input: {
  facts: ResendFacts;
  env: DeployEnv;
  nowMs: number;
  confirmSent: boolean;
  replay: ResendAuditOutcome | null;
}): ResendDecision {
  const { facts, env, nowMs, confirmSent, replay } = input;
  if (replay !== null) return { kind: 'replay', outcome: replay };
  if (!environmentAllows(env, facts.realness)) return refuse('wrong-environment', STATUS_CONFLICT);
  if (facts.status !== PAID_STATUS) return refuse('not-paid', STATUS_CONFLICT);
  if (facts.ticketCount < 1) return refuse('no-tickets', STATUS_CONFLICT);
  if (facts.claimCount >= RESEND_MAX_PER_ORDER) return refuse('limit-reached', STATUS_TOO_MANY);
  if (facts.lastClaimAtMs !== null) {
    const elapsed = nowMs - facts.lastClaimAtMs;
    if (elapsed < RESEND_COOLDOWN_MS) {
      const retry = Math.ceil((RESEND_COOLDOWN_MS - elapsed) / MS_PER_SECOND);
      return refuse('cooldown', STATUS_TOO_MANY, retry);
    }
  }
  const alreadySent =
    facts.receiptStatus === SENT_RECEIPT_STATUS || facts.receiptStatus === TIMED_OUT_RECEIPT_STATUS;
  if (alreadySent && !confirmSent) return refuse('confirm-needed', STATUS_CONFLICT);
  return { kind: 'send' };
}

/** b***@domain: the first character of the local part and the full domain, nothing else. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
}

/**
 * What the admin saw when opening the confirm step: the buyer address and the confirmed tickets.
 * The claim re-reads both and refuses when they differ, so the mail never goes to an address or
 * ticket set the admin did not confirm.
 */
export function resendFingerprint(buyerEmail: string, bookingRefs: readonly string[]): string {
  const refs = [...bookingRefs].sort().join(',');
  return createHash('sha256')
    .update(`${buyerEmail.trim().toLowerCase()}\n${refs}`)
    .digest('hex');
}

/** Audit document id for one claim: the key is never used as an id. */
export function resendKeyHash(orderId: string, key: string): string {
  return createHash('sha256').update(`${orderId}${KEY_HASH_SEPARATOR}${key}`).digest('hex');
}

export interface ResendActor {
  uid: string;
  email?: string | null;
}

export interface ResendAuditInput {
  key: string;
  actor: ResendActor;
  env: DeployEnv;
  nowMs: number;
  recipientMasked: string;
  ticketCount: number;
  confirmedResend: boolean;
  outcome: ResendAuditOutcome;
  errorType?: string | null;
}

export interface ResendAuditDoc {
  key: string;
  actorUid: string;
  actorEmail: string | null;
  env: DeployEnv;
  at: Date;
  recipientMasked: string;
  ticketCount: number;
  confirmedResend: boolean;
  outcome: ResendAuditOutcome;
  errorType: string | null;
}

/** Every key present, none undefined (Firestore rejects undefined); never the full address. */
export function buildResendAuditDoc(input: ResendAuditInput): ResendAuditDoc {
  return {
    key: input.key,
    actorUid: input.actor.uid,
    actorEmail: input.actor.email ?? null,
    env: input.env,
    at: new Date(input.nowMs),
    recipientMasked: input.recipientMasked,
    ticketCount: input.ticketCount,
    confirmedResend: input.confirmedResend,
    outcome: input.outcome,
    errorType: input.errorType ?? null,
  };
}

// ---- The email the order produced: shared with the staff script ----

export interface ResendPosition {
  bookingRef: string;
  attendeeName: string;
  ticketType: string;
  chosenDay: string | null;
}

export interface EmailFields {
  amountPaid?: string;
  paymentStatus?: string;
  complimentary?: true;
  visitDate?: string;
}

export interface ResendOrder {
  orderId: string;
  /** An admin-issued comp: the email says Complimentary ticket, never an amount or Paid. */
  complimentary: boolean;
  reference: string;
  amount: number;
  buyerEmail: string;
  buyerName: string;
  recoveryToken: string | null;
  positions: ResendPosition[];
}

export interface ConfirmationSendInput extends EmailFields {
  orderId: string;
  buyerEmail: string;
  buyerName: string;
  recoveryToken: string | null;
  /** Undefined for a comp (no payment reference), so the PDF is named by its booking reference. */
  orderReference?: string;
  positions: {
    bookingRef: string;
    attendeeName: string;
    ticketType: string;
    /** Comps only: a comp has no payment reference to look the day up by, so it travels here. */
    chosenDay?: string | null;
  }[];
}

/** A comp prints the Complimentary ticket line (as the route's email does); a sale prints the amount. */
export function selectEmailFields(
  order: Pick<ResendOrder, 'complimentary' | 'amount' | 'positions'>,
  builders: {
    comp(chosenDay: string | null): EmailFields;
    paid(amount: number, chosenDay: string | null): EmailFields;
  }
): EmailFields {
  const chosenDay = order.positions[0]?.chosenDay ?? null;
  return order.complimentary ? builders.comp(chosenDay) : builders.paid(order.amount, chosenDay);
}

export function buildSendInput(order: ResendOrder, fields: EmailFields): ConfirmationSendInput {
  return {
    orderId: order.orderId,
    buyerEmail: order.buyerEmail,
    buyerName: order.buyerName,
    recoveryToken: order.recoveryToken,
    orderReference: order.complimentary ? undefined : order.reference,
    positions: order.positions.map(({ bookingRef, attendeeName, ticketType, chosenDay }) => ({
      bookingRef,
      attendeeName,
      ticketType,
      // A paid order's PDF reads its days by payment reference, so its input stays as it was.
      ...(order.complimentary ? { chosenDay } : {}),
    })),
    ...fields,
  };
}

// ---- The orchestration ----

export interface ResendRunInput {
  bookingRef: string;
  idempotencyKey: string;
  confirmSent: boolean;
  expectedFingerprint?: string;
  env: DeployEnv;
  nowMs: number;
  actor: ResendActor;
}

export interface ResendClaimInput {
  orderId: string;
  key: string;
  actor: ResendActor;
  env: DeployEnv;
  nowMs: number;
  confirmSent: boolean;
  /** Absent for a caller with no drawer (the staff script): the fresh read is used unchecked. */
  expectedFingerprint?: string;
}

/** The order as the claim transaction read it: the snapshot the email is built from. */
export interface FreshOrderRead {
  facts: ResendFacts;
  fingerprint: string;
  sendInput: ConfirmationSendInput;
}

export type ClaimVerdict =
  | { kind: 'claimed'; ticketCount: number; recipientMasked: string; sendInput: ConfirmationSendInput }
  | { kind: 'lost' }
  | { kind: 'changed' };

/**
 * Judges a claim on the facts read inside the transaction. A fingerprint that differs from the
 * one the admin confirmed is `changed` (nothing is sent); otherwise the rules are re-run on the
 * fresh facts, and a claim carries the fresh recipient, ticket count and send input.
 */
export function judgeClaim(
  fresh: FreshOrderRead,
  input: Pick<ResendClaimInput, 'env' | 'nowMs' | 'confirmSent' | 'expectedFingerprint'>
): ClaimVerdict {
  if (input.expectedFingerprint !== undefined && input.expectedFingerprint !== fresh.fingerprint) {
    return { kind: 'changed' };
  }
  const decision = decideResend({
    facts: fresh.facts,
    env: input.env,
    nowMs: input.nowMs,
    confirmSent: input.confirmSent,
    replay: null,
  });
  if (decision.kind !== 'send') return { kind: 'lost' };
  return {
    kind: 'claimed',
    ticketCount: fresh.facts.ticketCount,
    recipientMasked: maskEmail(fresh.facts.buyerEmail),
    sendInput: fresh.sendInput,
  };
}

export interface ResendFinishInput {
  orderId: string;
  key: string;
  outcome: ResendOutcome;
  errorType: string | null;
}

export interface ResendDeps {
  loadOrder(bookingRef: string): Promise<{
    orderId: string;
    facts: ResendFacts;
    sendInput: ConfirmationSendInput;
  } | null>;
  /** The stored outcome of an earlier claim with this key on this order, or null. */
  findReplay(input: { orderId: string; key: string }): Promise<ResendAuditOutcome | null>;
  /** Atomically re-decides on fresh facts and writes the audit document and the order's meta. */
  claim(input: ResendClaimInput): Promise<ClaimVerdict>;
  send(input: ConfirmationSendInput, env: DeployEnv): Promise<void>;
  finish(input: ResendFinishInput): Promise<void>;
}

export interface ResendRunResult {
  status: number;
  body: Record<string, unknown>;
}

const STATUS_OK = 200;
const STATUS_NOT_FOUND = 404;
const STATUS_BAD_GATEWAY = 502;

function replayResult(outcome: ResendAuditOutcome): ResendRunResult {
  if (outcome === 'failed') {
    return { status: STATUS_BAD_GATEWAY, body: { code: 'send-failed', replayed: true } };
  }
  // A claim that never finished may still have delivered, so it reads as timed-out.
  const shown = outcome === 'sent' ? 'sent' : 'timed-out';
  return { status: STATUS_OK, body: { success: true, outcome: shown, replayed: true } };
}

type SendSettled = { outcome: 'sent' } | { outcome: 'timed-out' } | { outcome: 'failed'; errorType: string };

async function sendWithCap(send: () => Promise<void>, capMs: number): Promise<SendSettled> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<'cap'>((resolve) => {
    timer = setTimeout(() => resolve('cap'), capMs);
  });
  const sending = send().then(() => 'done' as const);
  // A rejection after the cap already won must not become an unhandled rejection.
  sending.catch(() => undefined);
  try {
    const first = await Promise.race([sending, capped]);
    return first === 'cap' ? { outcome: 'timed-out' } : { outcome: 'sent' };
  } catch (error) {
    return { outcome: 'failed', errorType: builtInErrorLabel(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** Load, decide, claim, send (capped), record. Answers codes only: no message, no address. */
export async function runResend(
  input: ResendRunInput,
  deps: ResendDeps,
  opts: { capMs?: number } = {}
): Promise<ResendRunResult> {
  const loaded = await deps.loadOrder(input.bookingRef);
  if (!loaded) return { status: STATUS_NOT_FOUND, body: { code: 'not-found' } };
  const { orderId, facts, sendInput } = loaded;
  const replay = await deps.findReplay({ orderId, key: input.idempotencyKey });
  const decision = decideResend({
    facts,
    env: input.env,
    nowMs: input.nowMs,
    confirmSent: input.confirmSent,
    replay,
  });
  if (decision.kind === 'replay') return replayResult(decision.outcome);
  if (decision.kind === 'refuse') {
    const body: Record<string, unknown> = { code: decision.code };
    if (decision.retryAfterSeconds !== undefined) body.retryAfterSeconds = decision.retryAfterSeconds;
    return { status: decision.status, body };
  }

  const claim = await deps.claim({
    orderId,
    key: input.idempotencyKey,
    actor: input.actor,
    env: input.env,
    nowMs: input.nowMs,
    confirmSent: input.confirmSent,
    ...(input.expectedFingerprint === undefined ? {} : { expectedFingerprint: input.expectedFingerprint }),
  });
  if (claim.kind === 'lost') {
    return { status: STATUS_TOO_MANY, body: { code: 'cooldown' } };
  }
  if (claim.kind === 'changed') {
    return { status: STATUS_CONFLICT, body: { code: 'order-changed' } };
  }

  // The claim's own read is the snapshot the email is built from, never the pre-claim load; the
  // fallback serves a stub claim that read nothing.
  const outgoing = claim.sendInput ?? sendInput;
  const settled = await sendWithCap(
    () => deps.send(outgoing, input.env),
    opts.capMs ?? RESEND_SEND_CAP_MS
  );
  await deps.finish({
    orderId,
    key: input.idempotencyKey,
    outcome: settled.outcome,
    errorType: settled.outcome === 'failed' ? settled.errorType : null,
  });
  if (settled.outcome === 'failed') {
    return { status: STATUS_BAD_GATEWAY, body: { code: 'send-failed' } };
  }
  return { status: STATUS_OK, body: { success: true, outcome: settled.outcome } };
}
