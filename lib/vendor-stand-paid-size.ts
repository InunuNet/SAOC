import { formatRandWithCents } from '@/components/nos/cheapest-admission';
import { paymentRecordVisibleIn, type DeployEnv } from '@/lib/deploy-env';
import type { VendorStandOrderStatus } from '@/types/index';

// Admin display only: compares the booth size a vendor registered with the size on their stand
// order (the vendor may pick a different size on the payment page). Nothing here blocks or changes
// a payment. The amount shown is the order's `amount` (the real price), never
// `expectedGatewayAmount` (the gateway figure, which is a token amount in sandbox mode).

const REGISTERED_SIZE_COUNTS: Readonly<Record<string, number>> = { single: 1, double: 2, triple: 3 };
const SIZE_WORDS: Readonly<Record<number, string>> = { 1: 'single', 2: 'double', 3: 'triple' };
const STAND_ORDER_STATUSES: readonly VendorStandOrderStatus[] = ['pending', 'paid', 'failed', 'cancelled'];

/** List marker for a paid order whose size differs from the registered size. */
export const PAID_SIZE_MISMATCH_MARKER = 'Stand size differs';
export const PAID_SIZE_MISMATCH_TITLE =
  'The stand size paid for differs from the size registered. Open the vendor to check the stand allocation.';

/** Stand size words as the registration form shows them, for the admin detail page and drawer. */
export const STAND_SIZE_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  single: '1 Single Stand — 2.5m x 3m',
  double: '2 Stands (Double) — 5m x 3m',
  triple: '3 Stands (Triple) — 7m x 3m',
};

export interface StandOrderSizeFacts {
  status: VendorStandOrderStatus | null;
  /** Booth count on the order (1, 2 or 3); null when the order carries none. */
  boothCount: number | null;
  /** The order's real price in rand; null when absent. */
  amount: number | null;
}

export interface StandSizeComparison {
  /** Label for the order-size row, or null when the order has no size to show. */
  sizeLabel: string | null;
  /** Size word on the order (`single`, `double`, `triple`); null when the order has no size. */
  sizeKey: string | null;
  /** Status note for an order that is not paid, e.g. `stand payment pending`; null when paid. */
  statusNote: string | null;
  /** Rand text for a paid order, whether or not the order carries a size. */
  amountText: string | null;
  /** Set only for a paid order whose size differs from the registered size. */
  mismatch: 'up' | 'down' | null;
  notice: string | null;
}

function sizeCount(value: unknown): number | null {
  return typeof value === 'number' && value in SIZE_WORDS ? value : null;
}

/** Registered size as a count: `boothSize` first, else a legacy `boothCount` of 1 to 3. */
export function registeredBoothCount(submission: {
  boothSize?: unknown;
  boothCount?: unknown;
}): number | null {
  if (typeof submission.boothSize === 'string' && submission.boothSize in REGISTERED_SIZE_COUNTS) {
    return REGISTERED_SIZE_COUNTS[submission.boothSize];
  }
  return sizeCount(submission.boothCount);
}

/** Reads a raw vendorStandOrders document defensively; undefined means no (visible) order. */
export function readStandOrderSizeFacts(
  data: Record<string, unknown> | undefined,
): StandOrderSizeFacts | null {
  if (!data) return null;
  const status = STAND_ORDER_STATUSES.find((value) => value === data.status) ?? null;
  const amount = typeof data.amount === 'number' && Number.isFinite(data.amount) ? data.amount : null;
  return { status, boothCount: sizeCount(data.boothSize), amount };
}

export function compareStandSize(
  submission: { boothSize?: unknown; boothCount?: unknown },
  order: StandOrderSizeFacts | null,
): StandSizeComparison {
  const empty: StandSizeComparison = {
    sizeLabel: null,
    sizeKey: null,
    statusNote: null,
    amountText: null,
    mismatch: null,
    notice: null,
  };
  if (order === null) return empty;

  const paid = order.status === 'paid';
  const amountText =
    paid && order.amount !== null ? formatRandWithCents(order.amount) : null;
  if (order.boothCount === null) return { ...empty, amountText };

  const registered = registeredBoothCount(submission);
  const paidWord = SIZE_WORDS[order.boothCount];
  const mismatch =
    paid && registered !== null && registered !== order.boothCount
      ? order.boothCount > registered
        ? 'up'
        : 'down'
      : null;
  return {
    sizeLabel: paid ? 'Stand size paid' : 'Stand size selected',
    sizeKey: paidWord,
    statusNote: paid ? null : `stand payment ${order.status ?? 'status unknown'}`,
    amountText,
    mismatch,
    notice:
      mismatch === null || registered === null
        ? null
        : `Paid for a ${paidWord} stand; registered as ${SIZE_WORDS[registered]}. Check the stand allocation.`,
  };
}

/** True when a paid order's size differs from the registered size (the list marker). */
export function hasPaidSizeMismatch(
  submission: { boothSize?: unknown; boothCount?: unknown },
  order: StandOrderSizeFacts | null,
): boolean {
  return compareStandSize(submission, order).mismatch !== null;
}

/** Reads one raw vendorStandOrders document by submission id; undefined when it does not exist. */
export type StandOrderReader = (submissionId: string) => Promise<Record<string, unknown> | undefined>;

/**
 * Detail page loader: the order's size facts for one submission, or null when there is no order or
 * it belongs to the other environment (DR3: such an order reads as not started).
 */
export async function loadStandPaidSizeView(
  read: StandOrderReader,
  submissionId: string,
  env: DeployEnv,
): Promise<StandOrderSizeFacts | null> {
  const data = await read(submissionId);
  if (!data || !paymentRecordVisibleIn(env, data.issuedInTestMode)) return null;
  return readStandOrderSizeFacts(data);
}

/**
 * List page map: submission id to true for every submission whose paid order differs in size.
 * The stand order doc id is the submission id, so there is exactly one order per submission.
 */
export function buildSizeMismatchMap(
  submissions: ReadonlyArray<{ id: string; boothSize?: unknown; boothCount?: unknown }>,
  ordersBySubmission: Readonly<Record<string, StandOrderSizeFacts | null>>,
): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const submission of submissions) {
    if (hasPaidSizeMismatch(submission, ordersBySubmission[submission.id] ?? null)) {
      map[submission.id] = true;
    }
  }
  return map;
}

/** List page map: submission id to the rand text of its paid order, for the drawer. */
export function buildStandAmountMap(
  submissions: ReadonlyArray<{ id: string }>,
  ordersBySubmission: Readonly<Record<string, StandOrderSizeFacts | null>>,
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const submission of submissions) {
    const text = compareStandSize({}, ordersBySubmission[submission.id] ?? null).amountText;
    if (text !== null) map[submission.id] = text;
  }
  return map;
}
