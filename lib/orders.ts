import { getFirestore, Timestamp } from 'firebase-admin/firestore';

import { isLookupableRef } from '@/lib/booking-ref';
import { envOfPaymentRecord, orderModeMatches } from '@/lib/deploy-env';
import type { GatewayMode } from '@/lib/deploy-env';
import { initAdmin } from '@/lib/firebase-admin';
import { PENDING_PAYMENT_HOLD_MINUTES } from '@/lib/payments/pending-hold';
import type { PaymentStatus } from '@/lib/payments/types';
import type { OrderRecoveryRecord } from '@/lib/recovery-access';
import { generateBookingRefQrDataUri } from '@/lib/qr';
import type { Order, OrderStatus, Ticket, TicketStatus, TicketType } from '@/types/index';

/**
 * F2 (ticketing-foundation) — orders/positions creation primitive (§4.2-§4.4).
 *
 * `orders` sits between `show` and `tickets` (positions). This module is the shared
 * creation primitive later features (F8 comp tickets, F10 checkout/ITN rewrite) build
 * on; it does not itself rewire checkout or the ITN route — see
 * contracts/golden/ticketing-f2-orders-model/README.md "Scope boundary".
 */

export const ORDERS_COLLECTION = 'orders';

const TICKETS_COLLECTION = 'tickets';

export interface CreateOrderPositionInput {
  /** Omit to auto-generate a Firestore id (real purchases). Callers supply a fixed id only
   *  for deliberately idempotent fixture writes (contract checks) — see the golden
   *  README's "Fixture lifecycle". */
  orderId?: string;
  /** The position's document id, same convention as checkout's existing
   *  `tickets.doc(bookingRef)` — always caller-supplied, never auto-generated, so the
   *  booking reference and the Firestore doc id are always the same value. */
  bookingRef: string;
  showId: string;
  buyerName: string;
  buyerEmail: string;
  attendeeName: string;
  attendeeEmail: string;
  ticketType: TicketType;
  amount: number;
  orderStatus: OrderStatus;
  positionStatus: TicketStatus;
  idempotencyKey: string;
  expiresAt: Timestamp | null;
  /** Caller-supplied, not defaulted to null: F8's comp route and F10's ITN two-write both
   *  need to set a real purchase timestamp at creation time in some call shapes (a comp is
   *  'paid' the instant it's created), so this primitive doesn't assume "always null at
   *  creation" the way checkout's current flat write does. */
  purchasedAt: Timestamp | null;
  gateway: string | null;
  gatewayPaymentId: string | null;
  m_payment_id: string | null;
  pf_payment_id: string | null;
  /** F8 (ticketing-foundation) — the issuing staff member's email for a comp position,
   *  threaded onto the written position as `compedBy: input.compedBy ?? null`. Additive:
   *  omitting it (every pre-F8 call shape) still compiles and still writes `null`. */
  compedBy?: string | null;
  /** The visit day (YYYY-MM-DD) of a day-selection ticket, written onto the position as
   *  `chosenDay: input.chosenDay ?? null`. The door refuses a day-selection ticket without one
   *  (decideDayAdmission, 'wrong_day'), so a comp of such a type must carry it. Additive: omitting
   *  it writes `null`, the same value checkout writes for a type with no day. */
  chosenDay?: string | null;
  /** live-beta-split F4 — the stamp for this order and its position, from the request's payment
   *  mode (issuedInTestModeFor). Required: no call shape may default it. */
  issuedInTestMode: boolean;
}

export interface CreateOrderPositionResult {
  orderId: string;
  ticketId: string;
}

// ---------------------------------------------------------------------------------------------
// F8 (ticketing-foundation) — deliberately narrow structural interfaces matching only the
// surface createOrderWithPosition() actually calls, so the real `Firestore`/`Transaction`
// classes from firebase-admin already satisfy them with zero adapter code. This is what makes
// A4's in-memory fake-store proof possible without ever touching live Firestore — see
// contracts/golden/ticketing-f8-comp-tickets/README.md.
// ---------------------------------------------------------------------------------------------

export interface OrdersDocRefLike {
  id: string;
  get?(): Promise<OrdersDocSnapshotLike>;
  update?(data: Record<string, unknown>): Promise<unknown>;
}

export interface OrdersCollectionLike {
  doc(id?: string): OrdersDocRefLike;
}

export interface OrdersTransactionLike {
  set(ref: OrdersDocRefLike, data: Record<string, unknown>): unknown;
  get?(ref: OrdersDocRefLike): Promise<{ exists: boolean }>;
}

export interface OrdersFirestoreLike {
  collection(name: string): OrdersCollectionLike;
  runTransaction<T>(fn: (transaction: OrdersTransactionLike) => Promise<T> | T): Promise<T>;
}

/**
 * Writes one `orders/{orderId}` document and one `tickets/{bookingRef}` document — the
 * position — inside a single transaction, with the position's `orderId` set to the
 * order's resolved id.
 *
 * Uses `transaction.set()` (idempotent upsert), NOT `transaction.create()` — deliberately
 * different from checkout's existing `tickets.doc(bookingRef)` create-and-fail-on-collision
 * semantics, because this function is also the deliberately-idempotent fixture-creation
 * path contract checks reuse across repeated runs (see the golden README's "Fixture
 * lifecycle"). Real callers (F8's comp route, F10's checkout rewrite) always pass a fresh,
 * cryptographically random bookingRef from `generateBookingRef()`, so idempotent-by-id
 * semantics never mask a real collision in production use — a collision there would
 * require `generateBookingRef()` itself to repeat, which is the same ~60-bit-entropy
 * assumption checkout already relies on today.
 *
 * Additive-only on the position (see the golden README's "Field-move decision, revised"):
 * `amount`/`purchasedAt`/`m_payment_id`/`pf_payment_id` are duplicated onto BOTH the order
 * and the position so every live `Ticket`-typed consumer keeps working unmodified until
 * F10's backfill makes the order the sole source of truth. `gateway`/`gatewayPaymentId`
 * are genuinely new, order-only concepts and are NOT duplicated onto the position.
 *
 * `deps.db` (F8) — optional, defaults to the real `getFirestore(initAdmin())` when omitted,
 * so every existing call shape (no second argument) keeps compiling and behaving identically.
 * Passing an `OrdersFirestoreLike`-shaped fake store is what lets F8's A4 prove the
 * order/position pair-write is genuinely atomic without ever touching live Firestore.
 */
export async function createOrderWithPosition(
  input: CreateOrderPositionInput,
  deps: {
    db?: OrdersFirestoreLike;
    /** Runs inside the transaction after the replay check and before the first write; a throw
     *  aborts the pair-write. The comp route uses it for the capacity check, so the seat count and
     *  the write are one atomic step. Omitted by every other caller. */
    beforeWrite?: (transaction: OrdersTransactionLike) => Promise<void>;
  } = {}
): Promise<CreateOrderPositionResult> {
  const { issuedInTestMode } = input;
  const db: OrdersFirestoreLike = deps.db ?? getFirestore(initAdmin());
  const orders = db.collection(ORDERS_COLLECTION);
  const tickets = db.collection(TICKETS_COLLECTION);

  const orderRef = input.orderId ? orders.doc(input.orderId) : orders.doc();
  const orderId = orderRef.id;
  const positionRef = tickets.doc(input.bookingRef);

  await db.runTransaction(async (transaction) => {
    // Real Firestore transactions can read existing refs. A replay must retain their
    // original provenance, including a missing marker on a legacy record.
    if (transaction.get) {
      const existingOrder = await transaction.get(orderRef);
      const existingPosition = await transaction.get(positionRef);
      if (existingOrder.exists !== existingPosition.exists) {
        throw new Error('Order and ticket must be created together');
      }
      if (existingOrder.exists) return;
    }
    if (deps.beforeWrite) await deps.beforeWrite(transaction);

    const order: Omit<Order, 'id'> = {
      issuedInTestMode,
      showId: input.showId,
      buyerName: input.buyerName,
      buyerEmail: input.buyerEmail,
      amount: input.amount,
      status: input.orderStatus,
      expiresAt: input.expiresAt,
      idempotencyKey: input.idempotencyKey,
      purchasedAt: input.purchasedAt,
      gateway: input.gateway,
      gatewayPaymentId: input.gatewayPaymentId,
      m_payment_id: input.m_payment_id,
      pf_payment_id: input.pf_payment_id,
      // ozow-sandbox-toggle F1 — this creation primitive predates the flag and is not the
      // live checkout call path; always null, same as every pre-F1 order.
      expectedGatewayAmount: null,
    };
    transaction.set(orderRef, order);

    const position: Omit<Ticket, 'id'> = {
      issuedInTestMode,
      bookingRef: input.bookingRef,
      showId: input.showId,
      attendeeName: input.attendeeName,
      attendeeEmail: input.attendeeEmail,
      ticketType: input.ticketType,
      status: input.positionStatus,
      amount: input.amount,
      purchasedAt: input.purchasedAt,
      checkedInAt: null,
      m_payment_id: input.m_payment_id,
      pf_payment_id: input.pf_payment_id,
      orderId,
      compedBy: input.compedBy ?? null,
      chosenDay: input.chosenDay ?? null,
      expiresAt: input.expiresAt,
    };
    transaction.set(positionRef, position);
  });

  return { orderId, ticketId: positionRef.id };
}

// ---------------------------------------------------------------------------------------------
// F10 (ticketing-foundation) — the ITN update path: resolve an existing 'reserved' order/
// position pair by m_payment_id and flip both to 'paid' atomically. Deliberately SIBLING
// interfaces to the F8 ones above, not a widening of them — see
// contracts/golden/ticketing-f10-itn-repin/README.md "Why two interface families, not one
// widened one" for why OrdersTransactionLike/OrdersFirestoreLike/OrdersCollectionLike (F8,
// already shipped) are left untouched rather than extended in place.
// ---------------------------------------------------------------------------------------------

export interface OrdersDocSnapshotLike {
  readonly id: string;
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface OrdersQuerySnapshotLike {
  empty: boolean;
  docs: OrdersDocSnapshotLike[];
}

export interface OrdersLimitedQueryLike {
  get(): Promise<OrdersQuerySnapshotLike>;
}

export interface OrdersQueryLike {
  limit(n: number): OrdersLimitedQueryLike;
  get(): Promise<OrdersQuerySnapshotLike>;
}

export interface OrdersCollectionRwLike extends OrdersCollectionLike {
  where(field: string, op: '==', value: unknown): OrdersQueryLike;
}

export interface OrdersTransactionRwLike extends OrdersTransactionLike {
  get(ref: OrdersDocRefLike): Promise<OrdersDocSnapshotLike>;
  update(ref: OrdersDocRefLike, data: Record<string, unknown>): unknown;
}

export interface OrdersBatchLike {
  update(ref: OrdersDocRefLike, data: Record<string, unknown>): unknown;
  commit(): Promise<unknown>;
}

export interface OrdersFirestoreRwLike {
  collection(name: string): OrdersCollectionRwLike;
  batch(): OrdersBatchLike;
  runTransaction<T>(fn: (transaction: OrdersTransactionRwLike) => Promise<T> | T): Promise<T>;
}

/** The provider-neutral "buyer did not pay" verdicts a gateway notification can report. */
export type GatewayVerdictStatus = Extract<PaymentStatus, 'cancelled' | 'failed' | 'abandoned'>;

const GATEWAY_VERDICT_STATUSES: ReadonlySet<string> = new Set<GatewayVerdictStatus>([
  'cancelled',
  'failed',
  'abandoned',
]);

export type FindReservedOrderResult =
  | { status: 'not-found' }
  | {
      status: 'already-settled';
      orderStatus: OrderStatus;
      /** The gateway payment id stored when the order was settled, null when none was stored. */
      gatewayPaymentId: string | null;
      orderId: string;
      /** The order's mode stamp exactly as stored: it picks which key verifies a replay. */
      issuedInTestMode: unknown;
    }
  | {
      status: 'reserved';
      amount: number;
      orderId: string;
      expectedGatewayAmount: number | null;
      /** The hold's expiry as this (already-made) read saw it; the notification handler uses it
       *  after the commit to tell whether the payment landed late. */
      expiresAt: Timestamp | null;
      /** The gateway the order was created under, from this same read (no extra Firestore read),
       *  so the verdict writer can refuse a notification arriving on another gateway's route. */
      gateway: string | null;
      /** A terminal verdict already recorded on the order, so a replayed notification can skip
       *  the write. */
      gatewayReportedStatus: GatewayVerdictStatus | null;
      /** The order's mode stamp exactly as stored, from this same read. The handler refuses a
       *  notification whose verifying key mode differs (split F4), and the receipt and admin
       *  notice derive their environment from it (split F5): a webhook's own host is unknown. */
      issuedInTestMode: unknown;
    };

/**
 * Read-only, NOT transactional — an optimisation and amount-check path only, mirroring the
 * pre-F10 route's own initial ticket lookup. The authoritative status check and write happen
 * inside markOrderAndPositionPaidByPaymentId's own transaction below; this function's result
 * can be stale under concurrent ITN delivery and must never be relied on for the write
 * decision itself.
 *
 * F2 (payment-provider-seam, orders-query-race-spec §3 "C") — the located document's id is
 * now returned in the 'reserved' result so the caller can pass it to
 * markOrderAndPositionPaidByPaymentId and skip that function's own index query entirely. Two
 * independent index reads of the same key at two different moments can disagree; a caller
 * that already holds the ref should never re-derive it from a second query.
 */
export async function findReservedOrderByPaymentId(
  mPaymentId: string,
  deps: { db?: OrdersFirestoreRwLike } = {}
): Promise<FindReservedOrderResult> {
  const db: OrdersFirestoreRwLike = deps.db ?? (getFirestore(initAdmin()) as unknown as OrdersFirestoreRwLike);
  const orders = db.collection(ORDERS_COLLECTION);
  const snapshot = await orders.where('m_payment_id', '==', mPaymentId).limit(1).get();

  if (snapshot.empty) {
    return { status: 'not-found' };
  }

  const orderDoc = snapshot.docs[0];
  const order = orderDoc.data() as Partial<Order> | undefined;
  const orderStatus = order?.status;
  if (orderStatus !== 'reserved') {
    return {
      status: 'already-settled',
      orderStatus: orderStatus as OrderStatus,
      gatewayPaymentId: order?.gatewayPaymentId ?? null,
      orderId: orderDoc.id,
      issuedInTestMode: order?.issuedInTestMode,
    };
  }

  return {
    status: 'reserved',
    amount: Number(order?.amount),
    orderId: orderDoc.id,
    expectedGatewayAmount: order?.expectedGatewayAmount ?? null,
    expiresAt: order?.expiresAt instanceof Timestamp ? order.expiresAt : null,
    gateway: order?.gateway ?? null,
    gatewayReportedStatus: order?.gatewayReportedStatus ?? null,
    issuedInTestMode: order?.issuedInTestMode,
  };
}

export type MarkOrderPaidOutcome =
  | {
      committed: true;
      orderId: string;
      buyerEmail: string;
      buyerName: string;
      recoveryToken: string | null;
      positions: {
        bookingRef: string;
        attendeeName: string;
        ticketType: TicketType;
        chosenDay: string | null;
      }[];
    }
  | {
      committed: false;
      reason:
        | 'order-not-found'
        | 'order-vanished'
        | 'order-payment-id-mismatch'
        | 'order-gateway-mismatch'
        | 'order-mode-mismatch'
        | 'order-not-reserved'
        | 'position-not-found';
      /** Only set when reason is 'order-gateway-mismatch' — the order's actual stored gateway,
       *  for loud diagnostic logging alongside expectedGateway. */
      storedGateway?: string | null;
      /** Only set when reason is 'order-gateway-mismatch' — the provider currently processing
       *  this notification (input.expectedGateway echoed back), for the same logging. */
      expectedGateway?: string;
    };

export interface MarkOrderAndPositionPaidInput {
  m_payment_id: string;
  gatewayPaymentId: string | null;
  now: Timestamp;
  /**
   * F2 (payment-provider-seam, orders-query-race-spec §3 "C") — the order's document id, as
   * already located by findReservedOrderByPaymentId. When supplied, the order ref is resolved
   * directly (`orders.doc(orderId)`) and the redundant `orders.where('m_payment_id', ...)`
   * index query below is skipped entirely, so the orders index is read at most once per
   * notification. The query survives only as a fallback for callers that supply no id.
   */
  orderId?: string;
  /**
   * F2 (ozow-payment-provider, Codex GPT-5.5 cross-model review, 2026-08-22) — the id of the
   * provider CURRENTLY processing this notification (paymentProvider.id from the caller's
   * shared handler). A notification's own m_payment_id/orderId only proves it references SOME
   * order; without also checking that order's stored `gateway` against the provider that is
   * actually confirming it, a notification arriving on the wrong gateway's route (id
   * collision, replay, or any reference overlap across providers) could settle an order that
   * was created under a different gateway using this notification's data. Checked inside the
   * transaction, same place and same reasoning as the existing order-payment-id-mismatch guard.
   */
  expectedGateway: string;
  /**
   * live-beta-split F4 — the mode of the key that verified this notification. Re-checked inside
   * the transaction against the order's stored stamp (orderModeMatches), from the same order
   * read, so a sandbox notice can never settle a live order or the reverse even if the earlier
   * non-transactional check was stale.
   */
  mode: GatewayMode;
}

/**
 * Flips an existing 'reserved' order and its one child position to 'paid' together, inside a
 * single Firestore transaction. Order and position refs are resolved by query BEFORE the
 * transaction (ref-resolution only, mirroring the pre-F10 route's own pattern); the
 * authoritative re-read, idempotency check, and write all happen inside the transaction, so
 * whichever concurrent/duplicate delivery commits first wins and every other one observes the
 * now-'paid' order and no-ops. See the golden README's "Idempotency" section.
 *
 * `deps.db` — optional, defaults to the real `getFirestore(initAdmin())` when omitted, same
 * convention as `createOrderWithPosition`'s `deps.db` above.
 */
export async function markOrderAndPositionPaidByPaymentId(
  input: MarkOrderAndPositionPaidInput,
  deps: { db?: OrdersFirestoreRwLike } = {}
): Promise<MarkOrderPaidOutcome> {
  const db: OrdersFirestoreRwLike = deps.db ?? (getFirestore(initAdmin()) as unknown as OrdersFirestoreRwLike);
  const orders = db.collection(ORDERS_COLLECTION);
  const tickets = db.collection(TICKETS_COLLECTION);

  let orderRefId: string;
  if (input.orderId) {
    orderRefId = input.orderId;
  } else {
    const orderSnapshot = await orders.where('m_payment_id', '==', input.m_payment_id).limit(1).get();
    if (orderSnapshot.empty) {
      return { committed: false, reason: 'order-not-found' };
    }
    orderRefId = orderSnapshot.docs[0].id;
  }
  const orderRef = orders.doc(orderRefId);

  const positionSnapshot = await tickets.where('orderId', '==', orderRef.id).get();

  return db.runTransaction(async (transaction) => {
    const orderDoc = await transaction.get(orderRef);
    if (!orderDoc.exists) {
      // F2 (orders-query-race-spec §3 "D") — distinct from the pre-transaction query miss
      // above. This means the order existed when its ref was resolved (by query or by id)
      // and was gone by the time the transaction re-read it: a genuinely different, far
      // more alarming event than "never found it" and must not share a reason code with it.
      return { committed: false, reason: 'order-vanished' };
    }
    const order = orderDoc.data() as Partial<Order> | undefined;
    // F2 (payment-provider-seam, Codex GPT-5.5 cross-model review, 2026-08-20) — the orderId
    // supplied by the caller (from findReservedOrderByPaymentId's earlier, non-transactional
    // lookup) resolves the ref directly and skips this transaction's own where() query. That
    // is safe ONLY if we revalidate here that the document the ref actually points at still
    // belongs to THIS notification's m_payment_id. A stale or wrong orderId can point at a
    // real, still-'reserved' order for a DIFFERENT payment; without this check that order
    // would be marked paid for money it never received. Checked before the status check below
    // so a mismatched-identity order is never misdiagnosed as merely "already settled".
    if (order?.m_payment_id !== input.m_payment_id) {
      return { committed: false, reason: 'order-payment-id-mismatch' };
    }
    // F2 (ozow-payment-provider, Codex GPT-5.5 cross-model review, 2026-08-22) — the order this
    // notification resolved to (by payment reference, just revalidated above) must also have
    // been CREATED under the provider that is currently confirming it. Checked before the
    // status check below, same reasoning as order-payment-id-mismatch: a mismatched-gateway
    // order must never be misdiagnosed as merely "already settled".
    if (order?.gateway !== input.expectedGateway) {
      return {
        committed: false,
        reason: 'order-gateway-mismatch',
        storedGateway: (order?.gateway as string | null | undefined) ?? null,
        expectedGateway: input.expectedGateway,
      };
    }
    if (!orderModeMatches(order?.issuedInTestMode, input.mode)) {
      return { committed: false, reason: 'order-mode-mismatch' };
    }
    if (order?.status !== 'reserved') {
      return { committed: false, reason: 'order-not-reserved' };
    }

    if (positionSnapshot.empty) {
      return { committed: false, reason: 'position-not-found' };
    }

    // F2 (ticketing-multi-line-item-cart) — revalidate-exists and mark paid EVERY position
    // sharing this order, not just one. `.limit(1)` above was written when one order always
    // had exactly one position; once checkout can create N positions per order (F1 of this
    // contract), a `.limit(1)` position lookup here leaves N-1 paid-for tickets stuck
    // 'reserved' forever. `position-not-found` still means "found zero" — there is no window
    // where some positions of an order exist and others do not, since they are written
    // atomically together.
    // Sequential, not Promise.all — same posture as
    // lib/data/tickets.ts's getSoldCountsByTicketType/sequentialGet: interleaving concurrent
    // reads on the SAME transaction risks a deadlock.
    const positionRefs = positionSnapshot.docs.map((doc) => tickets.doc(doc.id));
    const positionDocs: OrdersDocSnapshotLike[] = [];
    for (const positionRef of positionRefs) {
      positionDocs.push(await transaction.get(positionRef));
    }
    if (positionDocs.some((doc) => !doc.exists)) {
      return { committed: false, reason: 'position-not-found' };
    }

    transaction.update(orderRef, {
      status: 'paid',
      gatewayPaymentId: input.gatewayPaymentId,
      purchasedAt: input.now,
    });

    const positions = positionRefs.map((positionRef, index) => {
      transaction.update(positionRef, {
        status: 'paid',
        purchasedAt: input.now,
      });
      const position = positionDocs[index].data() as Partial<Ticket> | undefined;
      return {
        bookingRef: (position?.bookingRef as string | undefined) ?? positionRef.id,
        attendeeName: (position?.attendeeName as string | undefined) ?? '',
        ticketType: position?.ticketType as TicketType,
        chosenDay: position?.chosenDay ?? null,
      };
    });

    return {
      committed: true,
      orderId: orderRef.id,
      buyerEmail: order?.buyerEmail ?? '',
      buyerName: order?.buyerName ?? '',
      recoveryToken: (order?.recoveryToken as string | null | undefined) ?? null,
      positions,
    };
  });
}

/** The only gateway-reported states the pending writer records: Ozow's Pending and
 *  PendingInvestigation, and PayFast's PENDING (its mapStatus already maps it to 'pending', so a
 *  verified PayFast ITN reaches this writer too). Anything else is refused so this writer can
 *  never be a back door. */
const PENDING_RAW_STATUSES: ReadonlySet<string> = new Set([
  'Pending',
  'PendingInvestigation',
  'PENDING',
]);

const MS_PER_MINUTE = 60_000;

export interface MarkOrderPaymentPendingInput {
  m_payment_id: string;
  /** The gateway's own status string; only Pending / PendingInvestigation are accepted. */
  rawStatus: string;
  now: Timestamp;
  orderId?: string;
  /** Same cross-gateway guard as MarkOrderAndPositionPaidInput.expectedGateway. */
  expectedGateway: string;
  /** Same in-transaction mode guard as MarkOrderAndPositionPaidInput.mode. */
  mode: GatewayMode;
}

export type MarkOrderPendingOutcome =
  | { committed: true; orderId: string; expiresAt: Timestamp }
  | {
      committed: false;
      reason: Extract<MarkOrderPaidOutcome, { committed: false }>['reason'] | 'unsupported-status';
      storedGateway?: string | null;
      expectedGateway?: string;
    };

function laterOf(current: unknown, candidate: Timestamp): Timestamp {
  const currentMillis =
    typeof current === 'object' && current !== null && typeof (current as Timestamp).toMillis === 'function'
      ? (current as Timestamp).toMillis()
      : Number.NEGATIVE_INFINITY;
  return currentMillis > candidate.toMillis() ? (current as Timestamp) : candidate;
}

/**
 * F31 -- a hash-verified, amount-matched gateway "Pending" report keeps the seat: the order and
 * EVERY position stay 'reserved', `expiresAt` is lifted to max(current, now + hold window) so the
 * lazy TTL release cannot hand the seat to someone else while the payment may still complete, and
 * `gatewayPending` records what was reported. It never marks anything paid, never shortens an
 * expiry, and re-verifies identity, gateway and 'reserved' status inside one transaction (same
 * guards, same reasons as markOrderAndPositionPaidByPaymentId). An order already past its TTL is
 * re-held -- the same accepted trade-off as a payment landing after TTL still winning its seat;
 * the reconciliation cron surfaces any reserved-and-expired order.
 */
export async function markOrderPaymentPendingByPaymentId(
  input: MarkOrderPaymentPendingInput,
  deps: { db?: OrdersFirestoreRwLike } = {}
): Promise<MarkOrderPendingOutcome> {
  if (!PENDING_RAW_STATUSES.has(input.rawStatus)) {
    return { committed: false, reason: 'unsupported-status' };
  }
  const db: OrdersFirestoreRwLike = deps.db ?? (getFirestore(initAdmin()) as unknown as OrdersFirestoreRwLike);
  const orders = db.collection(ORDERS_COLLECTION);
  const tickets = db.collection(TICKETS_COLLECTION);

  let orderRefId: string;
  if (input.orderId) {
    orderRefId = input.orderId;
  } else {
    const orderSnapshot = await orders.where('m_payment_id', '==', input.m_payment_id).limit(1).get();
    if (orderSnapshot.empty) {
      return { committed: false, reason: 'order-not-found' };
    }
    orderRefId = orderSnapshot.docs[0].id;
  }
  const orderRef = orders.doc(orderRefId);
  const positionSnapshot = await tickets.where('orderId', '==', orderRef.id).get();
  const holdUntil = Timestamp.fromMillis(
    input.now.toMillis() + PENDING_PAYMENT_HOLD_MINUTES * MS_PER_MINUTE
  );

  return db.runTransaction(async (transaction): Promise<MarkOrderPendingOutcome> => {
    const orderDoc = await transaction.get(orderRef);
    if (!orderDoc.exists) {
      return { committed: false, reason: 'order-vanished' };
    }
    const order = orderDoc.data() as Partial<Order> | undefined;
    if (order?.m_payment_id !== input.m_payment_id) {
      return { committed: false, reason: 'order-payment-id-mismatch' };
    }
    if (order?.gateway !== input.expectedGateway) {
      return {
        committed: false,
        reason: 'order-gateway-mismatch',
        storedGateway: (order?.gateway as string | null | undefined) ?? null,
        expectedGateway: input.expectedGateway,
      };
    }
    if (!orderModeMatches(order?.issuedInTestMode, input.mode)) {
      return { committed: false, reason: 'order-mode-mismatch' };
    }
    if (order?.status !== 'reserved') {
      return { committed: false, reason: 'order-not-reserved' };
    }
    if (positionSnapshot.empty) {
      return { committed: false, reason: 'position-not-found' };
    }

    // Sequential reads on the same transaction, as in markOrderAndPositionPaidByPaymentId.
    const positionRefs = positionSnapshot.docs.map((doc) => tickets.doc(doc.id));
    const positionDocs: OrdersDocSnapshotLike[] = [];
    for (const positionRef of positionRefs) {
      positionDocs.push(await transaction.get(positionRef));
    }
    if (positionDocs.some((doc) => !doc.exists)) {
      return { committed: false, reason: 'position-not-found' };
    }

    const expiresAt = laterOf(order?.expiresAt, holdUntil);
    transaction.update(orderRef, {
      expiresAt,
      gatewayPending: { rawStatus: input.rawStatus, at: input.now },
    });
    positionRefs.forEach((positionRef, index) => {
      const positionExpiry = laterOf(positionDocs[index].data()?.expiresAt, expiresAt);
      transaction.update(positionRef, { expiresAt: positionExpiry });
    });

    return { committed: true, orderId: orderRef.id, expiresAt };
  });
}

export interface MarkOrderGatewayVerdictInput {
  orderId: string;
  /** The provider-neutral status from PaymentProvider.mapStatus. */
  status: PaymentStatus;
  now: Timestamp;
  /** The provider processing this notification. */
  expectedGateway: string;
  /** What findReservedOrderByPaymentId already read on this same notification, passed in so the
   *  writer needs no read of its own. */
  known: { gateway: string | null; gatewayReportedStatus: GatewayVerdictStatus | null };
}

export type MarkOrderGatewayVerdictOutcome =
  | { recorded: true; orderId: string }
  | { recorded: false; reason: 'unsupported-status' | 'order-gateway-mismatch' | 'already-recorded' };

/**
 * Writes the verdict onto the order and onto each of its position docs (one field, `status`
 * untouched) in ONE batch, so the seat count, which reads ticket docs, frees the seat at once
 * (lib/data/tickets.ts stillHoldsSeat) and a partial failure can never leave the order marked but a
 * seat still held. `includeOrder` false is the idempotent repair of an already-recorded order: only
 * positions whose stamp differs are rewritten, and nothing is written when none differ. A position
 * that has meanwhile been paid ignores the field.
 */
async function stampVerdict(
  db: OrdersFirestoreRwLike,
  input: MarkOrderGatewayVerdictInput,
  includeOrder: boolean
): Promise<number> {
  const tickets = db.collection(TICKETS_COLLECTION);
  const snapshot = await tickets.where('orderId', '==', input.orderId).get();
  const stale = snapshot.docs.filter((doc) => doc.data()?.['gatewayReportedStatus'] !== input.status);
  if (!includeOrder && stale.length === 0) return 0;
  const batch = db.batch();
  if (includeOrder) {
    batch.update(db.collection(ORDERS_COLLECTION).doc(input.orderId), {
      gatewayReportedStatus: input.status,
      gatewayReportedAt: input.now,
    });
  }
  for (const doc of stale) {
    batch.update(tickets.doc(doc.id), { gatewayReportedStatus: input.status });
  }
  await batch.commit();
  return stale.length;
}

/**
 * Records a gateway's terminal "not paid" verdict (cancelled, failed, abandoned) on a still
 * 'reserved' order WITHOUT changing `status`, so a later Complete settles it exactly as before and
 * the reconciliation cron stops treating the buyer walking away as a stranded payment. The order
 * was read by the caller's lookup (which only returns 'reserved' orders), and the paid writer never
 * looks at these fields. The order verdict and every position stamp commit in one batch
 * (all-or-nothing). A replay of the same verdict re-checks the positions and repairs any whose stamp
 * differs, so an interrupted earlier delivery heals on the gateway's retry; a different verdict
 * simply overwrites. If a Complete lands between the lookup and this write the order is paid and
 * carries a harmless informational field (reconciliation only ever scans 'reserved').
 */
export async function markOrderGatewayVerdictByPaymentId(
  input: MarkOrderGatewayVerdictInput,
  deps: { db?: OrdersFirestoreRwLike } = {}
): Promise<MarkOrderGatewayVerdictOutcome> {
  if (!GATEWAY_VERDICT_STATUSES.has(input.status)) {
    return { recorded: false, reason: 'unsupported-status' };
  }
  if (input.known.gateway !== input.expectedGateway) {
    return { recorded: false, reason: 'order-gateway-mismatch' };
  }
  const db: OrdersFirestoreRwLike = deps.db ?? (getFirestore(initAdmin()) as unknown as OrdersFirestoreRwLike);
  if (input.known.gatewayReportedStatus === input.status) {
    await stampVerdict(db, input, false);
    return { recorded: false, reason: 'already-recorded' };
  }
  await stampVerdict(db, input, true);
  return { recorded: true, orderId: input.orderId };
}

// ---------------------------------------------------------------------------------------------
// F1 (confirmation-page-qr-and-download) — server-only read used by the confirmation page to
// render a real, scannable QR and buyer details straight into HTML. Deliberately NOT exposed
// through app/api/tickets/status/route.ts: that route stays { status }-only forever (see this
// feature's golden "The hard security constraint"), so this function is only ever called from a
// Server Component, never imported into a 'use client' file.
// ---------------------------------------------------------------------------------------------

/** Mirrors the confirmation page's existing CONFIRMED_STATUSES set — a 'reserved' position
 *  yields null here, same as an absent one, so the page falls back to the poller. */
const CONFIRMED_TICKET_STATUSES = new Set<TicketStatus>(['paid', 'checked-in']);

export interface ConfirmedTicketDisplay {
  bookingRef: string;
  attendeeName: string;
  ticketType: TicketType;
  amount: number;
  qrDataUri: string;
  /** F5: the buyer's chosen show day (YYYY-MM-DD) for day-selection tickets, else null. */
  chosenDay?: string | null;
}

/**
 * Looks up `tickets/{bookingRef}` directly (the position's document id IS the booking ref, same
 * convention as `createOrderWithPosition` and `lib/checkin.ts`) and returns the fields the
 * confirmation page needs to render, plus a freshly generated QR data URI.
 *
 * Fail-closed: returns `null` — never a partial object, never a thrown error for a merely
 * unconfirmed or absent ticket — unless the document exists AND its status is 'paid' or
 * 'checked-in'.
 */
export async function getConfirmedTicketForDisplay(
  bookingRef: string
): Promise<ConfirmedTicketDisplay | null> {
  if (bookingRef.trim().length === 0) {
    return null;
  }

  const db = getFirestore(initAdmin());
  const snapshot = await db.collection(TICKETS_COLLECTION).doc(bookingRef).get();
  if (!snapshot.exists) {
    return null;
  }

  const position = snapshot.data() as Partial<Ticket> | undefined;
  const status = position?.status;
  if (!status || !CONFIRMED_TICKET_STATUSES.has(status)) {
    return null;
  }

  const attendeeName = position?.attendeeName;
  const ticketType = position?.ticketType;
  const amount = position?.amount;
  if (!attendeeName || !ticketType || typeof amount !== 'number') {
    return null;
  }

  return {
    bookingRef,
    attendeeName,
    ticketType,
    amount,
    qrDataUri: await generateBookingRefQrDataUri(bookingRef),
  };
}

// ---------------------------------------------------------------------------------------------
// ticketing-multi-line-item-cart-ui (F3) — order-aware replacement call site for the
// confirmation page. NEW, additive sibling to getConfirmedTicketForDisplay above — that
// function is left UNCHANGED, still the subject of
// execution/checks/verify_confirmation_page.ts, which stays valid and green. See
// contracts/golden/ticketing-multi-line-item-cart-ui/README.md "F3".
// ---------------------------------------------------------------------------------------------

export interface ConfirmedOrderDisplay {
  reference: string;
  /** The order's Firestore document id. Server only: the confirmation page hashes it into the GA
   *  purchase dedupe key (lib/analytics/purchase-key.ts); it is never rendered or sent to a client. */
  orderId: string;
  /** Every PAID (or checked-in) position belonging to the order, reusing the existing
   *  per-position ConfirmedTicketDisplay shape unchanged. */
  positions: ConfirmedTicketDisplay[];
  /** The order's own environment (split F5): live only when it was issued outside test mode;
   *  an order with no stamp is beta. Links printed for it follow this, never the request host. */
  env: 'live' | 'beta';
}

/** The environment an order belongs to, from its own stamp. */
function orderEnvOf(order: Partial<Order> | undefined): 'live' | 'beta' {
  return envOfPaymentRecord(order?.issuedInTestMode) === 'live' ? 'live' : 'beta';
}

/**
 * Resolves the order via `orders.where('m_payment_id', '==', reference).limit(1)` (same
 * query shape `findReservedOrderByPaymentId` already uses), fails closed to null unless
 * `order.status === 'paid'`. Resolves EVERY position via `tickets.where('orderId', '==',
 * order.id).get()` — NO `.limit(1)`, same reasoning as `markOrderAndPositionPaidByPaymentId`'s
 * own fix above — filtered to the existing `CONFIRMED_TICKET_STATUSES`, generating one QR per
 * position via the SAME `generateBookingRefQrDataUri` (or the injected
 * `deps.generateQrDataUri`).
 *
 * Fails closed to null if, after filtering, zero positions qualify — this function does not
 * assume the reservation write always produces at least one confirmable position; it
 * re-derives fail-closed on its own data, never on a promise made elsewhere.
 *
 * `deps.db` — optional, defaults to the real `getFirestore(initAdmin())` when omitted, same
 * convention as `createOrderWithPosition`/`markOrderAndPositionPaidByPaymentId`'s `deps.db`.
 */
export async function getConfirmedOrderForDisplay(
  reference: string,
  deps: {
    db?: OrdersFirestoreRwLike;
    generateQrDataUri?: (bookingRef: string) => Promise<string>;
  } = {}
): Promise<ConfirmedOrderDisplay | null> {
  if (reference.trim().length === 0 || !isLookupableRef(reference)) {
    return null;
  }

  const db: OrdersFirestoreRwLike = deps.db ?? (getFirestore(initAdmin()) as unknown as OrdersFirestoreRwLike);
  const generateQrDataUri = deps.generateQrDataUri ?? generateBookingRefQrDataUri;
  const orders = db.collection(ORDERS_COLLECTION);
  const tickets = db.collection(TICKETS_COLLECTION);

  const orderSnapshot = await orders.where('m_payment_id', '==', reference).limit(1).get();
  if (orderSnapshot.empty) {
    return null;
  }
  const orderDoc = orderSnapshot.docs[0];
  const order = orderDoc.data() as Partial<Order> | undefined;
  if (order?.status !== 'paid') {
    return null;
  }

  const positionSnapshot = await tickets.where('orderId', '==', orderDoc.id).get();
  const confirmedPositions: ConfirmedTicketDisplay[] = [];
  for (const doc of positionSnapshot.docs) {
    const position = doc.data() as Partial<Ticket> | undefined;
    const status = position?.status;
    if (!status || !CONFIRMED_TICKET_STATUSES.has(status)) continue;

    const attendeeName = position?.attendeeName;
    const ticketType = position?.ticketType;
    const amount = position?.amount;
    if (!attendeeName || !ticketType || typeof amount !== 'number') continue;

    const bookingRef = (position?.bookingRef as string | undefined) ?? doc.id;
    confirmedPositions.push({
      bookingRef,
      attendeeName,
      ticketType,
      amount,
      qrDataUri: await generateQrDataUri(bookingRef),
      chosenDay: position?.chosenDay ?? null,
    });
  }

  if (confirmedPositions.length === 0) {
    return null;
  }

  return { reference, orderId: orderDoc.id, positions: confirmedPositions, env: orderEnvOf(order) };
}

// ---------------------------------------------------------------------------------------------
// nos-order-recovery — read-only lookup behind /tickets/recover. Reads the order by the id the
// signed recovery token carries (never a query on the token) and returns just what the access
// decision in lib/recovery-access.ts needs.
// ---------------------------------------------------------------------------------------------

export async function getOrderRecoveryRecord(
  orderId: string,
  deps: { db?: OrdersFirestoreRwLike } = {}
): Promise<OrderRecoveryRecord | null> {
  const db: OrdersFirestoreRwLike = deps.db ?? (getFirestore(initAdmin()) as unknown as OrdersFirestoreRwLike);
  const orderRef = db.collection(ORDERS_COLLECTION).doc(orderId);
  if (!orderRef.get) {
    throw new Error('orders doc reference does not support get()');
  }
  const snapshot = await orderRef.get();
  if (!snapshot.exists) {
    return null;
  }
  const order = snapshot.data() as Partial<Order> | undefined;
  return {
    reference: order?.m_payment_id ?? '',
    recoveryToken: order?.recoveryToken ?? null,
    status: order?.status ?? '',
  };
}

/**
 * The recovery page's display lookup, bound to the order the token authorised: reads
 * `orders/{orderId}` by id (never `m_payment_id`, which Firestore does not keep unique, so a
 * reference lookup could render another order's tickets), fails closed to null unless it is
 * `paid`, and keeps only that order's confirmed positions with the same filters and QR as
 * `getConfirmedOrderForDisplay`. The position loop is duplicated on purpose so the
 * payment-return lookup above stays byte-identical.
 */
export async function getConfirmedOrderByOrderId(
  orderId: string,
  deps: {
    db?: OrdersFirestoreRwLike;
    generateQrDataUri?: (bookingRef: string) => Promise<string>;
  } = {}
): Promise<ConfirmedOrderDisplay | null> {
  if (orderId.trim().length === 0) {
    return null;
  }

  const db: OrdersFirestoreRwLike = deps.db ?? (getFirestore(initAdmin()) as unknown as OrdersFirestoreRwLike);
  const generateQrDataUri = deps.generateQrDataUri ?? generateBookingRefQrDataUri;
  const orders = db.collection(ORDERS_COLLECTION);
  const tickets = db.collection(TICKETS_COLLECTION);

  // anchor: co-lookup
  const orderDoc = await orders.doc(orderId).get?.();
  if (!orderDoc) {
    throw new Error('orders doc reference does not support get()');
  }
  if (!orderDoc.exists) {
    return null;
  }
  const order = orderDoc.data() as Partial<Order> | undefined;
  // anchor: co-paid
  if (order?.status !== 'paid') {
    return null;
  }

  // anchor: co-positions
  const positionSnapshot = await tickets.where('orderId', '==', orderId).get();
  const confirmedPositions: ConfirmedTicketDisplay[] = [];
  for (const doc of positionSnapshot.docs) {
    const position = doc.data() as Partial<Ticket> | undefined;
    const status = position?.status;
    if (!status || !CONFIRMED_TICKET_STATUSES.has(status)) continue;

    const attendeeName = position?.attendeeName;
    const ticketType = position?.ticketType;
    const amount = position?.amount;
    if (!attendeeName || !ticketType || typeof amount !== 'number') continue;

    const bookingRef = (position?.bookingRef as string | undefined) ?? doc.id;
    confirmedPositions.push({
      bookingRef,
      attendeeName,
      ticketType,
      amount,
      qrDataUri: await generateQrDataUri(bookingRef),
      chosenDay: position?.chosenDay ?? null,
    });
  }

  if (confirmedPositions.length === 0) {
    return null;
  }

  return {
    reference: order.m_payment_id ?? '',
    orderId,
    positions: confirmedPositions,
    env: orderEnvOf(order),
  };
}
