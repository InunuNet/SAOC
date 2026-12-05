import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';
import { resolveAdminNoticeRecipients } from '@/lib/admin-recipients';
import { envOfPaymentRecord } from '@/lib/deploy-env';
import { sendEmail, TICKETS_FROM_ADDRESS } from '@/lib/email';
import ReconciliationAlert from '@/emails/ReconciliationAlert';
import { ORDERS_COLLECTION } from '@/lib/orders';
import type { Order } from '@/types/index';

// Same local-const-per-file precedent lib/orders.ts and lib/checkin.ts already use for this
// collection name rather than exporting a shared constant.
const TICKETS_COLLECTION = 'tickets';

/**
 * order-reconciliation F1 — detects orders stranded `status == 'reserved'` past their
 * `expiresAt`, tracks an idempotent alert-bookkeeping timestamp, and sends a real email so a
 * human notices instead of depending on someone stumbling onto it (see
 * .agent/memory/project/specs/order-reconciliation/goldens/README.md).
 *
 * HARD BOUNDARY: this file never imports `markOrderAndPositionPaidByPaymentId` (the only
 * function in this codebase that can flip an order's `status` to `'paid'`) and never makes a
 * PayFast HTTP call. It flags stranded orders for a human; it never auto-settles one. See the
 * goldens README's "Recovery — deliberately NOT built in this contract" for the full reasoning.
 */

/** Only reservations that expired within this window are candidates. Older ones are abandoned
 *  carts, not stranded payments, and re-alerting them forever costs writes and buries the real
 *  signal. 7 days survives a multi-day outage of the cron without dropping a real stranded order. */
export const STRANDED_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Documents fetched per query page. */
export const STRANDED_PAGE_SIZE = 50;

/** Hard ceiling on candidates per run, so one run's reads and writes stay bounded. The window is
 *  read newest first, so if the ceiling is ever hit it is the oldest candidates that are cut. */
export const STRANDED_CANDIDATE_CEILING = 500;

// ---------------------------------------------------------------------------------------------
// Deliberately narrow structural interfaces matching only the read/write surface this module
// actually calls, so the real `Firestore` class already satisfies them with zero adapter code
// — same injectable `deps.db` pattern lib/orders.ts's `OrdersFirestoreLike`/`OrdersFirestoreRwLike`
// already establish. This is what lets check-detects-stranded-orders.mjs (A2) prove the
// detection + re-alert filter logic against a fake, in-memory store without ever touching live
// Firestore.
// ---------------------------------------------------------------------------------------------

export interface ReconciliationDocSnapshotLike {
  readonly id: string;
  data(): Record<string, unknown> | undefined;
}

export interface ReconciliationQuerySnapshotLike {
  empty: boolean;
  docs: ReconciliationDocSnapshotLike[];
}

export interface ReconciliationQueryLike {
  where(field: string, op: '==' | '<' | '>', value: unknown): ReconciliationQueryLike;
  orderBy(field: string, direction: 'asc' | 'desc'): ReconciliationQueryLike;
  startAfter(snapshot: ReconciliationDocSnapshotLike): ReconciliationQueryLike;
  limit(count: number): ReconciliationQueryLike;
  get(): Promise<ReconciliationQuerySnapshotLike>;
}

/** Just enough of a `DocumentReference` for `ReconciliationBatchLike.update` to key off — the
 *  real `DocumentReference` already has `id`, so this costs zero adapter code for the real
 *  client, same as `lib/orders.ts`'s `OrdersDocRefLike`. */
export interface ReconciliationDocRefLike {
  readonly id: string;
}

export interface ReconciliationCollectionLike {
  where(field: string, op: '==' | '<' | '>', value: unknown): ReconciliationQueryLike;
  doc(id: string): ReconciliationDocRefLike;
}

/** Just enough of a `WriteBatch` for `markOrdersAlerted`'s per-order atomic write — see that
 *  function's header for why a batch (not two independent updates) is required here. */
export interface ReconciliationBatchLike {
  update(ref: ReconciliationDocRefLike, data: Record<string, unknown>): unknown;
  commit(): Promise<unknown>;
}

export interface ReconciliationFirestoreLike {
  collection(name: string): ReconciliationCollectionLike;
  batch(): ReconciliationBatchLike;
}

function defaultDb(): ReconciliationFirestoreLike {
  return getFirestore(initAdmin()) as unknown as ReconciliationFirestoreLike;
}

/** A stranded order as returned by findStrandedOrders — the order's full stored fields plus
 *  its resolved Firestore document id under `orderId` (never `id`, to avoid colliding with any
 *  stray `id` field a fixture/order document happens to carry). */
export type StrandedOrder = Omit<Order, 'id'> & { orderId: string };

/**
 * Queries `orders` for `status == 'reserved'` that expired within STRANDED_LOOKBACK_MS, newest
 * first, paged by STRANDED_PAGE_SIZE up to STRANDED_CANDIDATE_CEILING (a warning is logged,
 * with no order data, if the ceiling is hit) — necessary but not
 * sufficient on its own to prove "stranded": an abandoned mid-checkout cart also matches
 * `status == 'reserved'`, and `expiresAt < now` is exactly what excludes it (a live checkout's
 * `expiresAt` is still in the future). See check-detects-stranded-orders.mjs (A2) for the full
 * negative-control table this filter is proven against.
 *
 * `deps.db` — optional, defaults to the real `getFirestore(initAdmin())` when omitted, same
 * convention as `lib/orders.ts`'s `deps.db`.
 */
export async function findStrandedOrders(
  now: Timestamp,
  deps: { db?: ReconciliationFirestoreLike } = {}
): Promise<StrandedOrder[]> {
  const db = deps.db ?? defaultDb();
  const windowStart = Timestamp.fromMillis(now.toMillis() - STRANDED_LOOKBACK_MS);
  const window = db
    .collection(ORDERS_COLLECTION)
    .where('status', '==', 'reserved')
    .where('expiresAt', '<', now)
    .where('expiresAt', '>', windowStart);

  try {
    return await collectCandidates(window.orderBy('expiresAt', 'desc'), 'newest-first');
  } catch (error) {
    if (!isMissingIndexError(error)) throw error;
    // The descending composite index is not deployed (or still building). Fall back to the
    // ascending order the original (status, expiresAt) index serves, so the hourly check keeps
    // running instead of failing outright. Same window, same paging and ceiling.
    console.warn(
      '[reconciliation] Descending (status, expiresAt) index unavailable; using ascending order',
      { code: errorCode(error) }
    );
    return collectCandidates(window, 'oldest-first');
  }
}

/** Firestore reports a missing or still-building composite index as gRPC FAILED_PRECONDITION. */
const FAILED_PRECONDITION_CODE = 9;

function errorCode(error: unknown): number | string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' || typeof code === 'string' ? code : null;
}

function isMissingIndexError(error: unknown): boolean {
  const code = errorCode(error);
  return code === FAILED_PRECONDITION_CODE || code === 'failed-precondition';
}

/** Pages through `query` PAGE_SIZE at a time until it runs out or the ceiling is reached. */
async function collectCandidates(
  query: ReconciliationQueryLike,
  direction: 'newest-first' | 'oldest-first'
): Promise<StrandedOrder[]> {
  const found: StrandedOrder[] = [];
  let cursor: ReconciliationDocSnapshotLike | null = null;
  // Every document read counts towards the ceiling, skipped ones included, so reads stay capped.
  let docsRead = 0;
  while (docsRead < STRANDED_CANDIDATE_CEILING) {
    const pageSize = Math.min(STRANDED_PAGE_SIZE, STRANDED_CANDIDATE_CEILING - docsRead);
    const page = await (cursor ? query.startAfter(cursor) : query).limit(pageSize).get();
    docsRead += page.docs.length;
    for (const doc of page.docs) {
      const order = doc.data() as Omit<Order, 'id'>;
      // Only an explicit buyer cancellation clears an order. 'failed' and 'abandoned' (not
      // documented as terminal by the gateway) still alert, once per order. Filtered in memory
      // so the query, and its indexes, stay exactly as they were.
      if (order.gatewayReportedStatus === 'cancelled') continue;
      found.push({ ...order, orderId: doc.id });
    }
    if (page.docs.length < pageSize) return found;
    cursor = page.docs[page.docs.length - 1];
  }

  // The last page was full and the ceiling is reached: there may be more candidates beyond it.
  console.warn('[reconciliation] Stranded-order candidate ceiling reached; some not scanned', {
    ceiling: STRANDED_CANDIDATE_CEILING,
    lookbackMs: STRANDED_LOOKBACK_MS,
    direction,
  });
  return found;
}

/**
 * Excludes any order that already carries `reconciliationAlertedAt` — the idempotency guard:
 * each stranded order is alerted exactly once, not again on every run until the lookback
 * window closes. The stamp is written only after the alert email sent, so a failed send still
 * retries on the next run. Pure — takes and returns plain data, no Firestore access.
 */
export function filterOrdersNeedingAlert(orders: StrandedOrder[]): StrandedOrder[] {
  return orders.filter((order) => !order.reconciliationAlertedAt);
}

/**
 * Thrown by `markOrdersAlerted` on a partial or total batch-commit failure. Same `.message`
 * text as the plain `Error` it replaces (see that function's throw site) — callers that already
 * inspect `.message` (e.g. order-reconciliation's check-partial-failure-atomicity.mjs) keep
 * working unmodified — plus a structured `failedOrderIds`, the same per-order failure list the
 * message text is built from, so `markOrdersAlertedForResponse` can split attempted ids into
 * alerted/failed without regex-parsing free text.
 */
export class MarkOrdersAlertedError extends Error {
  readonly failedOrderIds: string[];

  constructor(message: string, failedOrderIds: string[]) {
    super(message);
    this.name = 'MarkOrdersAlertedError';
    this.failedOrderIds = failedOrderIds;
  }
}

/**
 * Writes ONLY `reconciliationAlertedAt` — on `orders/{orderId}` for every given order id, and
 * on every `tickets/{id}` position whose `orderId` matches — never `status`, `amount`,
 * `gatewayPaymentId`, or `purchasedAt` on either collection.
 *
 * DELIBERATELY WRITTEN BUT CURRENTLY UNREAD: the position write was originally the substrate
 * for a capacity-hold feature (ticketing-capacity-reconciliation-hold — `stillHoldsSeat` in
 * lib/data/tickets.ts would have held a reconciliation-alerted seat past its `expiresAt`). That
 * feature was withdrawn before shipping: no field this codebase records can actually
 * distinguish "genuinely paid, ITN failed" from "an ordinary abandoned cart" (a `reserved`
 * document's `gatewayPaymentId`/`pf_payment_id` are only ever written in the SAME transaction
 * that flips `status` to `'paid'`, so a reserved doc can never carry one either way — see
 * docs/order-reconciliation.md "reconciliationAlertedAt on positions" for the full reasoning
 * and .agent/memory/project/specs/ticketing-capacity-reconciliation-hold/WITHDRAWN.md). This is
 * not dead code to rip out — it is a real, disclosed per-position record that a human was
 * alerted about that seat, and the natural substrate for any future manual-settle action.
 * `stillHoldsSeat` does NOT read it today.
 *
 * PER-ORDER ATOMICITY (added after Codex GPT-5.5 cross-model review flagged the original
 * two-independent-Promise.all version): the order's own stamp and every one of its positions'
 * stamps commit as a single `WriteBatch`, so either all of them land or none do. Without this,
 * a partial failure (order write succeeds, a position write throws) leaves
 * `orders/{orderId}.reconciliationAlertedAt` set — which suppresses re-alerting for
 * good (alerts are once per order) — while the position never got its matching stamp, an inconsistent
 * record independent of whether anything currently reads it: the order claims a human was
 * alerted about every one of its positions, and that would be false for this one. Batching, not
 * a transaction, is deliberate here: the position query result is read once, up front, outside
 * the atomic unit (a position created between that read and the commit is a race the next
 * reconciliation run picks up, not a partial-write hazard); nothing inside the batch depends on
 * a read happening inside it.
 *
 * Failure is isolated PER ORDER, not across the whole call: each order gets its own batch,
 * committed in parallel via `Promise.all`, so one order's batch failing never blocks or
 * corrupts another's — every other order is independently re-alertable regardless.
 *
 * `deps.db` — optional, defaults to the real `getFirestore(initAdmin())` when omitted.
 */
export async function markOrdersAlerted(
  orderIds: string[],
  now: Timestamp,
  deps: { db?: ReconciliationFirestoreLike } = {}
): Promise<void> {
  if (orderIds.length === 0) return;
  const db = deps.db ?? defaultDb();
  const orders = db.collection(ORDERS_COLLECTION);
  const tickets = db.collection(TICKETS_COLLECTION);

  // Promise.allSettled, not Promise.all: with a bare Promise.all, a second (or third) order's
  // rejection is dropped the instant the first one rejects — Promise.all only ever surfaces one
  // reason, so a caller investigating "order X wasn't alerted" from the thrown message alone
  // could miss that order Y silently failed too. allSettled lets every order's batch run to
  // completion independently and collects every failure, so the aggregated error below is
  // never missing a failed order id.
  const results = await Promise.allSettled(
    orderIds.map(async (orderId) => {
      const positions = await tickets.where('orderId', '==', orderId).get();
      const batch = db.batch();
      batch.update(orders.doc(orderId), { reconciliationAlertedAt: now });
      for (const doc of positions.docs) {
        batch.update(tickets.doc(doc.id), { reconciliationAlertedAt: now });
      }
      await batch.commit();
    })
  );

  const failures = results
    .map((result, index) => ({ result, orderId: orderIds[index] }))
    .filter((entry): entry is { result: PromiseRejectedResult; orderId: string } =>
      entry.result.status === 'rejected'
    );

  if (failures.length === 0) return;

  // Surfaced, never swallowed: every order whose batch commit failed is named here, with its
  // own reason, so the caller (app/api/admin/reconcile-orders/route.ts) can log exactly which
  // orders still need re-alerting next run instead of a single opaque failure. Orders NOT
  // listed here committed successfully — their order doc and every one of their position docs
  // landed atomically.
  const detail = failures
    .map(({ orderId, result }) => `${orderId}: ${String(result.reason)}`)
    .join('; ');
  throw new MarkOrdersAlertedError(
    `markOrdersAlerted: ${failures.length}/${orderIds.length} order(s) failed to commit their ` +
      `reconciliationAlertedAt batch (order + position writes are all-or-nothing per order, so ` +
      `none of these failed orders' docs were partially written) — ${detail}`,
    failures.map((entry) => entry.orderId)
  );
}

/** The HTTP-response-ready shape of a `markOrdersAlertedForResponse` call — see that
 *  function's header for what each field means. */
export interface AlertBookkeepingResult {
  alertedNow: string[];
  alertBookkeepingFailed: string[];
}

/**
 * Wraps `markOrdersAlerted`, reshaping its outcome into a response-ready
 * `{ alertedNow, alertBookkeepingFailed }` split so a caller reading the HTTP response can never
 * mistake an attempted-but-failed bookkeeping write for a real success (see
 * .agent/memory/project/specs/reconcile-response-accuracy/goldens/README.md for the full design
 * record).
 *
 * - Full success: every attempted id is in `alertedNow`; `alertBookkeepingFailed` is an empty
 *   array (present, never omitted — an omitted field is itself an ambiguous body).
 * - `MarkOrdersAlertedError`: split structurally off `error.failedOrderIds`, never by
 *   regex-parsing `.message` — `alertedNow` is every attempted id NOT in `failedOrderIds`,
 *   `alertBookkeepingFailed` is `failedOrderIds` itself.
 * - Any other thrown value (a shape `markOrdersAlerted` is not documented to produce):
 *   conservative fallback — `alertedNow` is empty, `alertBookkeepingFailed` is every attempted
 *   id. An unrecognized failure must never be read as "probably fine".
 */
export async function markOrdersAlertedForResponse(
  orderIds: string[],
  now: Timestamp,
  deps: { db?: ReconciliationFirestoreLike } = {}
): Promise<AlertBookkeepingResult> {
  try {
    await markOrdersAlerted(orderIds, now, deps);
    return { alertedNow: [...orderIds], alertBookkeepingFailed: [] };
  } catch (error) {
    // Logged HERE, at the point of the catch — this is the only place the real error object
    // (and, for MarkOrdersAlertedError, its aggregated per-order reason) still exists. The
    // caller only ever receives failedOrderIds back, never the error itself, so a caller-side
    // log (e.g. app/api/admin/reconcile-orders/route.ts) could only ever restate WHICH orders
    // failed, never WHY — a real regression this project shipped once already (a Firestore
    // permission/quota/network error, or any unexpected exception, silently discarded). See
    // .agent/memory/project/specs/reconcile-response-accuracy/goldens/README.md "Failure
    // reason logging" and .claude/rules/coding.md "Every error path logs context... Never log
    // and swallow silently."
    if (error instanceof MarkOrdersAlertedError) {
      const failedOrderIds = error.failedOrderIds;
      console.error('[reconciliation] markOrdersAlerted failed for some orders', {
        operation: 'markOrdersAlertedForResponse',
        failedOrderIds,
        reason: error.message,
      });
      const alertedNow = orderIds.filter((orderId) => !failedOrderIds.includes(orderId));
      return { alertedNow, alertBookkeepingFailed: [...failedOrderIds] };
    }
    // Unrecognized shape — conservative: nothing is proven to have committed. Still logged with
    // the exception's own type/message, not just the order ids the caller will also see.
    console.error('[reconciliation] markOrdersAlerted threw an unrecognized error', {
      operation: 'markOrdersAlertedForResponse',
      orderIds,
      errorType: error instanceof Error ? error.constructor.name : typeof error,
      reason: error instanceof Error ? error.message : String(error),
    });
    return { alertedNow: [], alertBookkeepingFailed: [...orderIds] };
  }
}

/**
 * Maps an `AlertBookkeepingResult.alertBookkeepingFailed` to the HTTP status the route should
 * return: 207 (Multi-Status) when at least one order's bookkeeping write failed to commit — the
 * primary side effect (the alert email) still went out, but the response is not a clean
 * success — or 200 when every attempted order's stamp committed. Pure function, independently
 * testable from the route.
 */
export function reconcileStatusFor(alertBookkeepingFailed: string[]): 200 | 207 {
  return alertBookkeepingFailed.length > 0 ? 207 : 200;
}

/** RECONCILIATION_ALERT_EMAIL stays as an optional EXTRA recipient; the shared admin list
 *  (lib/admin-recipients.ts) is always included. The audience follows the ORDER's environment
 *  (split F5), not the host that the scheduler happened to call: live gets the full list, beta
 *  gets the owner only. */
function reconciliationAlertRecipients(env: 'live' | 'beta'): string[] {
  const extra = process.env.RECONCILIATION_ALERT_EMAIL?.trim();
  return resolveAdminNoticeRecipients('nos', extra ? [extra] : [], { env });
}

/**
 * The environment an alert for this order belongs to. A malformed marker (`unknown`) is treated
 * as beta, so it can reach the owner only and never the committee.
 */
export function alertEnvOfOrder(order: Pick<StrandedOrder, 'issuedInTestMode'>): 'live' | 'beta' {
  return envOfPaymentRecord(order.issuedInTestMode) === 'live' ? 'live' : 'beta';
}

export interface ReconciliationAlertResult {
  /** Orders whose alert email was accepted; the only ones the caller may mark alerted. */
  sentOrderIds: string[];
  /** Environments whose email failed (their orders stay unmarked and retry next run). */
  failedEnvs: Array<'live' | 'beta'>;
}

/**
 * Sends one real email per environment that has orders needing an alert (so a beta test order
 * never alerts the committee). Reuses `lib/email.ts`'s `sendEmail` (Resend) +
 * `resolveReplyTo()` -- the alert is an email in a real inbox, not a `console.error` line.
 *
 * A failed send is reported in `failedEnvs` (never swallowed): the caller marks only
 * `sentOrderIds` alerted, so a failed group retries on the next run and a sent group is not
 * duplicated. A beta send refused by the daily cap lands here as a failure too.
 */
export async function sendReconciliationAlert(
  orders: StrandedOrder[],
  deps: { send?: typeof sendEmail } = {},
): Promise<ReconciliationAlertResult> {
  const send = deps.send ?? sendEmail;
  const result: ReconciliationAlertResult = { sentOrderIds: [], failedEnvs: [] };
  for (const env of ['live', 'beta'] as const) {
    const group = orders.filter((order) => alertEnvOfOrder(order) === env);
    if (group.length === 0) continue;
    const subject = `${group.length} stranded ticket order${group.length === 1 ? '' : 's'} need review — SAOC`;
    const react = ReconciliationAlert({
      orders: group.map((order) => ({
        orderId: order.orderId,
        buyerName: order.buyerName,
        buyerEmail: order.buyerEmail,
        amount: order.amount,
        m_payment_id: order.m_payment_id,
        paymentModeMismatch: order.paymentModeMismatch
          ? `${order.paymentModeMismatch.mode}/${order.paymentModeMismatch.provider}/${order.paymentModeMismatch.isTest}`
          : null,
      })),
    });
    try {
      // ONE send per environment to all its recipients: a single accept/reject, so a partial
      // failure cannot leave the orders unstamped and trigger a duplicate alert next run.
      await send({
        to: reconciliationAlertRecipients(env),
        subject,
        react,
        from: TICKETS_FROM_ADDRESS,
        env,
      });
      result.sentOrderIds.push(...group.map((order) => order.orderId));
    } catch (error) {
      console.error('[reconciliation] alert send failed', {
        env,
        orderCount: group.length,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      result.failedEnvs.push(env);
    }
  }
  return result;
}
