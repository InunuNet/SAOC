import type { Transaction } from 'firebase-admin/firestore';

import {
  aggregateRequestedQuantities,
  effectiveCapacity,
  planPooledCapacity,
  resolveDayQualifiedPoolKey,
  type CapacityPoolConfig,
} from '@/lib/checkout-reservation';
import { getSoldCountsByTicketType, getSoldCountsByTicketTypeAndDay } from '@/lib/data/tickets';
import type { DeployEnv } from '@/lib/deploy-env';
import type { OrdersTransactionLike } from '@/lib/orders';
import { DAY_VISITOR_DAY_CAP_POOL_KEY, DAY_VISITOR_SHAPED_SLUGS } from '@/lib/provisional-figures';
import { resolveActiveShow } from '@/lib/show-resolution';
import { isTicketOnSale, qaFixturesAllowed, ticketTypeMatchesActiveShow } from '@/lib/ticket-on-sale';
import { client } from '@/sanity/lib/client';
import {
  activeShowWindowQuery,
  ticketTypeBySlugQuery,
  ticketTypesByPoolQuery,
} from '@/sanity/queries';

/**
 * T-BUG 9 (Codex round 1) — a comp must pass the same catalogue and capacity gates a purchase does.
 *
 * Two steps, split by what they may touch:
 *  1. `resolveCompStockPlan` runs BEFORE the write: it reads the ticket catalogue (Sanity), refuses an
 *     unknown, inactive, demo or other-show type, and builds the same capacity inputs checkout builds
 *     (effective ceiling per pool, pool siblings, the day-visitor per-day ceiling).
 *  2. `assertCompFitsStock` runs INSIDE the order transaction: it counts the seats held (the very
 *     counters checkout uses) and refuses with `CompOverCapacityError` before any write.
 * The arithmetic is checkout's own `planPooledCapacity` over `getSoldCountsByTicketType` and
 * `getSoldCountsByTicketTypeAndDay`; nothing here is a second counter. Comps count against stock
 * (status 'paid') and are not revenue (amount 0), so a comp seat is a real seat.
 */

type SanityFetch = <T>(query: string, params?: Record<string, unknown>) => Promise<T>;

interface CatalogueType {
  slug: string | null;
  demo: boolean | null;
  active: unknown;
  category: unknown;
  isWorkshopSession: unknown;
  price: unknown;
  regularPrice: unknown;
  earlyBirdCutoff: unknown;
  show: { _ref: string } | null | undefined;
  capacity: unknown;
  releasedQuantity: unknown;
  capacityPool: unknown;
  headcountPerUnit: unknown;
  requiresDaySelection: unknown;
}

interface PoolSibling {
  slug: string | null;
  headcountPerUnit: unknown;
}

interface ShowActivation {
  _id: string;
  active: boolean | null;
  startDate?: unknown;
  endDate?: unknown;
}

export interface CompStockPlan {
  requestedQtyByType: Record<string, number>;
  capacityByType: Record<string, number>;
  poolConfigByType: Record<string, CapacityPoolConfig>;
  /** Present for a day-selection comp: checkout's second, per-day check. */
  dayCap: {
    requestedQtyByType: Record<string, number>;
    capacityByType: Record<string, number>;
    poolConfigByType: Record<string, CapacityPoolConfig>;
  } | null;
}

export type CompStockResolution =
  | { ok: true; plan: CompStockPlan }
  | { ok: false; status: 400 | 500; error: string };

/** Thrown inside the order transaction when the comp's seat would exceed capacity. */
export class CompOverCapacityError extends Error {
  readonly ticketTypes: string[];

  constructor(ticketTypes: string[]) {
    super('comp would exceed capacity');
    this.name = 'CompOverCapacityError';
    this.ticketTypes = ticketTypes;
  }
}

const UNKNOWN_TYPE_ERROR = (slug: string): string => `Unknown ticketType: ${slug}`;
const UNUSABLE_TYPE_ERROR = 'This ticket type is not available for purchase. Please contact us.';
const WORKSHOP_ERROR = 'Workshop tickets are coming soon and cannot be bought yet.';
const CATALOGUE_READ_ERROR = 'Unable to look up ticket pricing. Please try again.';

function isInteger(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

function isOptionalReleased(value: unknown): value is number | null | undefined {
  if (value === null || value === undefined) return true;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isOptionalPool(value: unknown): value is string | null | undefined {
  if (value === null || value === undefined) return true;
  return typeof value === 'string' && value.trim().length > 0;
}

function isOptionalHeadcount(value: unknown): value is number | null | undefined {
  if (value === null || value === undefined) return true;
  return isInteger(value, 1);
}

function refuseUnusable(slug: string, field: string): CompStockResolution {
  console.error(`[comp-stock] ticketType '${slug}' has an unusable ${field}; refusing the comp.`);
  return { ok: false, status: 500, error: UNUSABLE_TYPE_ERROR };
}

const defaultFetch: SanityFetch = async (query, params) => {
  if (!client) throw new Error('Sanity client unavailable');
  return client.fetch(query, params ?? {});
};

async function readCatalogue(
  fetch: SanityFetch,
  slug: string
): Promise<{ doc: CatalogueType | null; activeShowId: string | null }> {
  const shows = (await fetch<ShowActivation[] | null>(activeShowWindowQuery)) ?? [];
  const activeShowId = resolveActiveShow(shows);
  const doc = await fetch<CatalogueType | null>(ticketTypeBySlugQuery, { slug });
  return { doc, activeShowId };
}

function dayCapPlan(
  slug: string,
  chosenDay: string,
  dayCapacity: number
): NonNullable<CompStockPlan['dayCap']> {
  const requestKey = resolveDayQualifiedPoolKey(slug, chosenDay, true);
  const poolKey = resolveDayQualifiedPoolKey(DAY_VISITOR_DAY_CAP_POOL_KEY, chosenDay, true);
  // Every day-visitor-shaped slug's sales for this day share the one pool (checkout's own rule).
  const poolConfigByType: Record<string, CapacityPoolConfig> = {};
  for (const shaped of DAY_VISITOR_SHAPED_SLUGS) {
    poolConfigByType[resolveDayQualifiedPoolKey(shaped, chosenDay, true)] = {
      pool: poolKey,
      headcountPerUnit: 1,
    };
  }
  return {
    requestedQtyByType: { [requestKey]: 1 },
    capacityByType: { [poolKey]: dayCapacity },
    poolConfigByType,
  };
}

async function readDayCapacity(
  fetch: SanityFetch,
  slug: string,
  ownCeiling: number
): Promise<number | CompStockResolution> {
  if (slug === DAY_VISITOR_DAY_CAP_POOL_KEY) return ownCeiling;
  const dayVisitor = await fetch<CatalogueType | null>(ticketTypeBySlugQuery, {
    slug: DAY_VISITOR_DAY_CAP_POOL_KEY,
  });
  if (!dayVisitor || !isInteger(dayVisitor.capacity, 0)) {
    return refuseUnusable(DAY_VISITOR_DAY_CAP_POOL_KEY, 'capacity');
  }
  if (!isOptionalReleased(dayVisitor.releasedQuantity)) {
    return refuseUnusable(DAY_VISITOR_DAY_CAP_POOL_KEY, 'releasedQuantity');
  }
  return effectiveCapacity(dayVisitor.capacity, dayVisitor.releasedQuantity);
}

async function readPoolSiblings(
  fetch: SanityFetch,
  pool: string,
  showId: string,
  poolConfigByType: Record<string, CapacityPoolConfig>
): Promise<CompStockResolution | null> {
  const siblings = (await fetch<PoolSibling[] | null>(ticketTypesByPoolQuery, { pool, showId })) ?? [];
  for (const sibling of siblings) {
    if (!sibling.slug || sibling.slug in poolConfigByType) continue;
    if (!isOptionalHeadcount(sibling.headcountPerUnit)) {
      return refuseUnusable(sibling.slug, 'headcountPerUnit');
    }
    poolConfigByType[sibling.slug] = { pool, headcountPerUnit: sibling.headcountPerUnit ?? 1 };
  }
  return null;
}

/**
 * Validates the comp's ticket type against the live catalogue and builds its capacity plan. An
 * unknown, inactive, demo or other-show type is a 400 (checkout's own wording); a misconfigured
 * document is a 500; a failed Sanity read is a 500 that guesses nothing.
 */
export async function resolveCompStockPlan(
  input: { ticketType: string; chosenDay: string | null; paymentsLive: boolean },
  deps: { fetch?: SanityFetch; now?: Date } = {}
): Promise<CompStockResolution> {
  const fetch = deps.fetch ?? defaultFetch;
  const slug = input.ticketType;
  let catalogue: Awaited<ReturnType<typeof readCatalogue>>;
  try {
    catalogue = await readCatalogue(fetch, slug);
  } catch (error) {
    console.error('[comp-stock] Failed to read the ticket catalogue:', error);
    return { ok: false, status: 500, error: CATALOGUE_READ_ERROR };
  }
  const { doc, activeShowId } = catalogue;
  if (!doc) return { ok: false, status: 400, error: UNKNOWN_TYPE_ERROR(slug) };
  const onSale = isTicketOnSale({
    doc,
    activeShowId,
    salesOpen: true,
    soldOut: false,
    now: deps.now ?? new Date(),
    qaFixturesAllowed: qaFixturesAllowed(process.env, input.paymentsLive),
  });
  if (onSale.reason === 'inactive') return { ok: false, status: 400, error: UNKNOWN_TYPE_ERROR(slug) };
  if (onSale.reason === 'demo') return { ok: false, status: 400, error: UNKNOWN_TYPE_ERROR(slug) };
  if (onSale.reason === 'coming-soon') return { ok: false, status: 400, error: WORKSHOP_ERROR };
  if (activeShowId === null || !ticketTypeMatchesActiveShow(doc, activeShowId)) {
    return { ok: false, status: 400, error: UNKNOWN_TYPE_ERROR(slug) };
  }
  if (!isInteger(doc.capacity, 0)) return refuseUnusable(slug, 'capacity');
  if (!isOptionalReleased(doc.releasedQuantity)) return refuseUnusable(slug, 'releasedQuantity');
  if (!isOptionalPool(doc.capacityPool)) return refuseUnusable(slug, 'capacityPool');
  if (!isOptionalHeadcount(doc.headcountPerUnit)) return refuseUnusable(slug, 'headcountPerUnit');

  const ceiling = effectiveCapacity(doc.capacity, doc.releasedQuantity ?? null);
  const pool = doc.capacityPool ?? null;
  const capacityByType: Record<string, number> = {};
  const poolConfigByType: Record<string, CapacityPoolConfig> = {};
  // Day-visitor has no whole-show pool: its per-day cap is its only ceiling (checkout's rule).
  if (slug !== DAY_VISITOR_DAY_CAP_POOL_KEY) {
    capacityByType[pool ?? slug] = ceiling;
    poolConfigByType[slug] = { pool, headcountPerUnit: doc.headcountPerUnit ?? 1 };
  }
  try {
    if (pool !== null) {
      const refusal = await readPoolSiblings(fetch, pool, activeShowId, poolConfigByType);
      if (refusal) return refusal;
    }
    let dayCap: CompStockPlan['dayCap'] = null;
    if (input.chosenDay !== null) {
      const dayCapacity = await readDayCapacity(fetch, slug, ceiling);
      if (typeof dayCapacity !== 'number') return dayCapacity;
      dayCap = dayCapPlan(slug, input.chosenDay, dayCapacity);
    }
    const requestedQtyByType =
      slug === DAY_VISITOR_DAY_CAP_POOL_KEY ? {} : aggregateRequestedQuantities([{ ticketType: slug }]);
    return { ok: true, plan: { requestedQtyByType, capacityByType, poolConfigByType, dayCap } };
  } catch (error) {
    console.error('[comp-stock] Failed to read the ticket catalogue:', error);
    return { ok: false, status: 500, error: CATALOGUE_READ_ERROR };
  }
}

/**
 * Runs inside the order transaction, before the first write: the same two checks checkout runs in
 * `reserveTicket` (per-day cap, then the pooled whole-show cap) over the same sold-seat counters.
 */
export async function assertCompFitsStock(
  plan: CompStockPlan,
  showId: string,
  transaction: OrdersTransactionLike,
  env: DeployEnv
): Promise<void> {
  // The order transaction is a real Firestore Transaction in production; OrdersTransactionLike is the
  // narrow shape the fake-store tests use, and the counters only ever call its query `get`.
  const tx = transaction as unknown as Transaction;
  const soldCounts = await getSoldCountsByTicketType(showId, tx, env);
  if (plan.dayCap) {
    const soldByDay = await getSoldCountsByTicketTypeAndDay(
      showId,
      new Set(DAY_VISITOR_SHAPED_SLUGS),
      tx,
      env
    );
    // A pre-day-selection position has no chosenDay, so its day is unknowable: it counts on every
    // day pool (checkout's legacy carve-out), never dropped and never guessed.
    const legacyHeads = DAY_VISITOR_SHAPED_SLUGS.reduce((total, slug) => total + (soldByDay[slug] ?? 0), 0);
    const sold = { ...soldByDay };
    if (legacyHeads > 0) {
      const dayPools = new Set(Object.values(plan.dayCap.poolConfigByType).map((config) => config.pool));
      for (const pool of dayPools) {
        if (pool !== null) sold[pool] = (sold[pool] ?? 0) + legacyHeads;
      }
    }
    const dayResult = planPooledCapacity({
      requestedQtyByType: plan.dayCap.requestedQtyByType,
      soldCountsByType: sold,
      capacityByType: plan.dayCap.capacityByType,
      poolConfigByType: plan.dayCap.poolConfigByType,
    });
    if (dayResult.kind === 'over-capacity') throw new CompOverCapacityError(dayResult.ticketTypes);
  }
  const result = planPooledCapacity({
    requestedQtyByType: plan.requestedQtyByType,
    soldCountsByType: soldCounts,
    capacityByType: plan.capacityByType,
    poolConfigByType: plan.poolConfigByType,
  });
  if (result.kind === 'over-capacity') throw new CompOverCapacityError(result.ticketTypes);
}
