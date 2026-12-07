// F17 (launch-weekend, scope E): the sold-out verdict for each admission SKU, the same
// pooled-capacity check /tickets runs (planPooledCapacity over getSoldCountsByTicketType),
// extracted so the tickets hub can show a sold-out SKU on its own action while its sibling
// stays live. Server-only: it reaches Firestore through the Admin SDK.
//
// This is a DISPLAY HINT. Checkout re-checks capacity authoritatively, so a failure here is
// logged by error name only and yields no sold-out flags rather than blocking the page.
import { unstable_cache } from 'next/cache';

import { sanityFetch } from '@/sanity/lib/fetch';
import {
  activeShowWindowQuery,
  activeTicketTypesByCategoryQuery,
  nationalShowSalesQuery,
  ticketTypesByPoolQuery,
} from '@/sanity/queries';
import {
  effectiveCapacity,
  planPooledCapacity,
  type CapacityPoolConfig,
} from '@/lib/checkout-reservation';
import type { TicketCardsOutput } from '@/lib/data/ticket-card-view-models';
import {
  buildHubCards,
  TICKET_CATEGORIES,
  type HubCmsTicketType,
} from '@/lib/data/ticket-hub-source';
import { getSoldCountsByTicketType, getSoldCountsByTicketTypeAndDay } from '@/lib/data/tickets';
import { filterPubliclyListableTicketTypes } from '@/lib/demo-ticket-type';
import { DAY_VISITOR_SELLABLE_DAYS, DAY_VISITOR_SHAPED_SLUGS } from '@/lib/provisional-figures';
import { resolveActiveShow } from '@/lib/show-resolution';
import { ticketTypeMatchesActiveShow } from '@/lib/ticket-on-sale';
import { NATIONAL_SHOW_ID } from '@/lib/tickets-constants';
import type { DeployEnv } from '@/lib/deploy-env';
import { requestHostContext } from '@/lib/request-deploy-env';

export interface AdmissionAvailabilitySource {
  slug: string;
  capacity: number;
  releasedQuantity?: number | null;
  capacityPool?: string | null;
  headcountPerUnit?: number | null;
}

interface PoolSibling {
  slug: string | null;
  headcountPerUnit?: number | null;
}

export async function getAdmissionSoldOutBySlug(
  types: AdmissionAvailabilitySource[],
  activeShowId: string | null,
  { live = false, env }: { live?: boolean; env?: DeployEnv } = {}
): Promise<Record<string, boolean>> {
  try {
    const stockEnv = env ?? (await requestHostContext()).env;
    // `live` is the single-type buy screens: a direct Firestore count, never the display cache.
    const soldCounts = live
      ? await getSoldCountsByTicketType(NATIONAL_SHOW_ID, undefined, stockEnv)
      : (await getCachedStockReading(stockEnv)).sold;
    const poolConfigByType: Record<string, CapacityPoolConfig> = {};
    const capacityByType: Record<string, number> = {};
    for (const t of types) {
      const poolKey = t.capacityPool ?? t.slug;
      poolConfigByType[t.slug] = {
        pool: t.capacityPool ?? null,
        headcountPerUnit: t.headcountPerUnit ?? 1,
      };
      const ceiling = effectiveCapacity(t.capacity, t.releasedQuantity);
      capacityByType[poolKey] =
        poolKey in capacityByType ? Math.min(capacityByType[poolKey], ceiling) : ceiling;
    }

    const poolKeys = new Set(
      types.map((t) => t.capacityPool).filter((pool): pool is string => Boolean(pool))
    );
    for (const poolKey of poolKeys) {
      const siblings =
        (await sanityFetch<PoolSibling[]>({
          query: ticketTypesByPoolQuery,
          params: { pool: poolKey, showId: activeShowId },
          tags: ['ticketType', 'sanity'],
          live,
        })) ?? [];
      for (const sibling of siblings) {
        if (!sibling.slug || sibling.slug in poolConfigByType) continue;
        poolConfigByType[sibling.slug] = {
          pool: poolKey,
          headcountPerUnit: sibling.headcountPerUnit ?? 1,
        };
      }
    }

    const soldOutBySlug: Record<string, boolean> = {};
    for (const t of types) {
      const check = planPooledCapacity({
        requestedQtyByType: { [t.slug]: 1 },
        soldCountsByType: soldCounts,
        capacityByType,
        poolConfigByType,
      });
      soldOutBySlug[t.slug] = check.kind === 'over-capacity';
    }
    return soldOutBySlug;
  } catch (error) {
    const name = error instanceof Error ? error.name : 'UnknownError';
    console.error(`[lib/data/admission-availability] sold-out read failed (${name})`);
    return {};
  }
}

const DAY_KEY_SEPARATOR = '::';

interface ShowActivation {
  _id: string;
  active: boolean | null;
}

export interface TicketCardViewModelsResult extends TicketCardsOutput {
  /** False when the CMS or the stock read failed: the cards then carry no stock numbers. */
  stockKnown: boolean;
  // The CMS sales switch the cards were masked with; false while it cannot be read.
  salesOpen: boolean;
}

const EMPTY_RESULT: TicketCardViewModelsResult = {
  cards: {},
  pool: null,
  dayPassFrom: null,
  stockKnown: false,
  salesOpen: false,
};

function splitSoldByDay(counts: Record<string, number>): Record<string, Record<string, number>> {
  const byDay: Record<string, Record<string, number>> = {};
  for (const [key, count] of Object.entries(counts)) {
    const at = key.indexOf(DAY_KEY_SEPARATOR);
    if (at < 0) continue;
    const slug = key.slice(0, at);
    const day = key.slice(at + DAY_KEY_SEPARATOR.length);
    byDay[slug] = { ...byDay[slug], [day]: count };
  }
  return byDay;
}

interface StockReading {
  sold: Record<string, number>;
  byDay: Record<string, Record<string, number>>;
}

/**
 * Display-only stock cache. The two scans cost about 2 x (paid + reserved ticket documents)
 * Firestore reads each, so an uncached read per page view and per sitemap fetch would exhaust the
 * free 50k reads/day as sales grow. One scan per TICKET_STOCK_REVALIDATE_SECONDS serves every page
 * that shows stock; `live: true` callers (the buy screens) bypass it. Checkout never reads
 * through this: it counts live, inside its own transaction, via
 * getSoldCountsByTicketType(showId, transaction) in lib/data/tickets.ts, so a stale display
 * number can never oversell. The scans stay full scans rather than count()
 * aggregations: seat expiry (stillHoldsSeat) is evaluated in memory because an `expiresAt`
 * range filter needs a composite index this project does not deploy, and the by-day split needs
 * per-document grouping.
 */
export const TICKET_STOCK_CACHE_TAG = 'ticket-stock';
export const TICKET_STOCK_REVALIDATE_SECONDS = 60;

/** The live scan behind the cache. A failure throws, so unstable_cache never stores it. */
async function scanStock(env: DeployEnv): Promise<StockReading> {
  const [sold, soldDayKeys] = await Promise.all([
    getSoldCountsByTicketType(NATIONAL_SHOW_ID, undefined, env),
    getSoldCountsByTicketTypeAndDay(
      NATIONAL_SHOW_ID,
      new Set(DAY_VISITOR_SHAPED_SLUGS),
      undefined,
      env
    ),
  ]);
  return { sold, byDay: splitSoldByDay(soldDayKeys) };
}

// The environment is an argument, so unstable_cache keys each environment's reading apart
// (live-beta-split F4): a beta page can never be served live stock, nor the reverse.
export const getCachedStockReading = unstable_cache(scanStock, [TICKET_STOCK_CACHE_TAG], {
  revalidate: TICKET_STOCK_REVALIDATE_SECONDS,
  tags: [TICKET_STOCK_CACHE_TAG],
});

/** `live` (the single-type buy screens) never touches the cache: it scans Firestore directly. */
async function readStock(live: boolean, env: DeployEnv): Promise<StockReading | null> {
  try {
    return live ? await scanStock(env) : await getCachedStockReading(env);
  } catch (error) {
    const name = error instanceof Error ? error.name : 'UnknownError';
    console.error(`[lib/data/admission-availability] stock read failed (${name})`);
    return null;
  }
}

/**
 * Every ticket card of the keepsake hub, from real stock only (R7). One loader for the hub, the
 * conferences page and the workshops page, so the three never disagree. The sold-out verdict is
 * the same pooled-capacity check checkout runs. A failure is logged by error name and yields
 * cards with no stock numbers, never an exception and never a sample figure. `live` skips the Sanity
 * data cache; the single-type buy screen sets it, the hub pages keep the 60 s cache.
 */
export async function loadTicketCardViewModels(
  { live = false, env }: { live?: boolean; env?: DeployEnv } = {},
): Promise<TicketCardViewModelsResult> {
  try {
    const stockEnv = env ?? (await requestHostContext()).env;
    const [byCategory, shows, salesState] = await Promise.all([
      Promise.all(
        TICKET_CATEGORIES.map((category) =>
          sanityFetch<HubCmsTicketType[]>({
            query: activeTicketTypesByCategoryQuery,
            params: { category },
            tags: ['ticketType', 'sanity'],
            live,
          })
        )
      ),
      sanityFetch<ShowActivation[]>({ query: activeShowWindowQuery, tags: ['show', 'sanity'], live }),
      sanityFetch<{ salesOpen?: boolean | null }>({
        query: nationalShowSalesQuery,
        tags: ['nationalShow', 'sanity'],
        live,
      }),
    ]);
    const salesOpen = salesState?.salesOpen === true;
    const cmsTypes = filterPubliclyListableTicketTypes(byCategory.flatMap((rows) => rows ?? []));
    const stock = await readStock(live, stockEnv);
    const activeShowId = resolveActiveShow(shows ?? []);

    const built = buildHubCards({
      cmsTypes,
      salesOpen,
      soldByType: stock ? stock.sold : {},
      soldByDay: stock ? stock.byDay : null,
      stockKnown: stock !== null,
      now: new Date(),
      showDays: DAY_VISITOR_SELLABLE_DAYS,
      activeShowId,
    });

    if (stock) {
      const sources: AdmissionAvailabilitySource[] = [];
      // Only the active show's types feed the pooled-capacity check: a type of another show that
      // shares a pool name must not lower the pool's ceiling and sell out an active-show card.
      for (const t of cmsTypes) {
        if (!ticketTypeMatchesActiveShow(t, activeShowId)) continue;
        if (typeof t.capacity !== 'number') continue;
        sources.push({
          slug: t.slug,
          capacity: t.capacity,
          releasedQuantity: t.releasedQuantity,
          capacityPool: t.capacityPool,
          headcountPerUnit: t.headcountPerUnit,
        });
      }
      const verdict = await getAdmissionSoldOutBySlug(sources, activeShowId, { live, env: stockEnv });
      for (const card of Object.values(built.cards)) {
        if (
          card &&
          card.state !== 'pricePending' &&
          card.state !== 'salesClosed' &&
          verdict[card.slug] === true
        ) {
          card.state = 'soldOut';
        }
      }
    }
    return { ...built, stockKnown: stock !== null, salesOpen };
  } catch (error) {
    const name = error instanceof Error ? error.name : 'UnknownError';
    console.error(`[lib/data/admission-availability] ticket cards load failed (${name})`);
    return EMPTY_RESULT;
  }
}
