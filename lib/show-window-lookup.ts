// Relative, not '@/'-aliased: A3-A8's check scripts import this module directly via
// `tsx/esm`, outside of Next.js's own module resolution, which is the only place the
// '@/*' path alias (tsconfig.json) is honoured at runtime. lib/comp-tickets.ts's '@/'
// imports get away with the alias only because they are `import type` (erased entirely
// at compile time); these are real value imports, so they must resolve without it.
import { client } from '../sanity/lib/client';
import { activeShowWindowQuery } from '../sanity/queries';

import type { ShowWindow, ShowWindowLookup } from './admin-auth';
import { resolveActiveShow, type ShowActivationFields } from './show-resolution';

/**
 * F13 (ticketing-foundation), blocking F13 (P1, escalated 2026-08-17). See
 * contracts/golden/ticketing-show-window-lookup/README.md for the full decision record —
 * caching posture, timezone posture, and the showId-vs-Sanity-_id identifier-space
 * distinction. This file closes the gap left by lib/admin-auth.ts:199's `() => null`
 * default ShowWindowLookup: no production implementation existed, so every per-show role
 * grant (e.g. a manager role scoped to a single show) was refused unconditionally, even
 * inside its own date window.
 */

/** A zero-arg data source for "the currently active show's date window, or null." Scoping by
 *  `showId` happens one level up, in `resolveShowWindowLookup` — see the golden README's
 *  "Why `showId` is not a Sanity `_id`" for why this deliberately does NOT take a showId. */
export type ShowWindowSource = () => Promise<ShowWindow | null>;

/** How long a cached show window is served before `ensureFresh` refetches and `read` refuses
 *  to serve the stale entry. Enforced at both the write (ensureFresh) and the read boundary
 *  (read), so a caller that skips ensureFresh can never see an arbitrarily stale window. */
export const SHOW_WINDOW_CACHE_TTL_MS = 60_000;

interface ShowWindowCacheEntry {
  window: ShowWindow | null;
  fetchedAt: Date;
}

/**
 * A single-source, TTL-bounded cache for one `ShowWindowSource`. Constructed with an explicit
 * `source` — no default — because an un-configured cache would be meaningless and would
 * silently always-refuse. Production code shares one instance via
 * `getProductionShowWindowCache()`; tests construct independent instances with injected
 * sources/TTLs so no state leaks between them.
 */
export class ShowWindowCache {
  private entry: ShowWindowCacheEntry | null = null;
  private lastReadFailed = false;

  constructor(
    private readonly source: ShowWindowSource,
    private readonly ttlMs: number = SHOW_WINDOW_CACHE_TTL_MS
  ) {}

  private isStale(now: Date): boolean {
    if (!this.entry) return true;
    return now.getTime() - this.entry.fetchedAt.getTime() >= this.ttlMs;
  }

  /** Fetches from `source` only when no entry exists or the existing entry is at least
   *  `ttlMs` old at `now`. Any thrown error from `source` is caught, logged, and treated
   *  identically to a null result — it never propagates out of this method. */
  async ensureFresh(now: Date): Promise<void> {
    if (!this.isStale(now)) return;

    let window: ShowWindow | null;
    try {
      window = await this.source();
    } catch (error) {
      console.error('[show-window-lookup] ShowWindowSource threw; keeping the last good window', {
        operation: 'ShowWindowCache.ensureFresh',
        error,
      });
      this.lastReadFailed = true;
      // A failed read is not an answer: never cache it. Keep the last good window and
      // restart its TTL so the source is retried after one more interval. With no good
      // entry nothing is cached, so the next call retries and read() stays null (closed).
      //
      // Accepted trade-offs (lead ruling 3 Dec 2026: specs/launch-round2-fixes/goldens/
      // BUGS-TO-FIX.md, Batch F, T-BUG 5):
      // 1. Capability checks use the non-throwing lookup and fail closed: on a cold cache with
      //    a failed read, a show-scoped door-staff account gets 403 until a read succeeds.
      //    Deliberate (permissions never fail open) and predates this change.
      // 2. After one good read, a failed refresh keeps serving the last good window with no
      //    maximum age, so the door stays open through a content-system outage. The window's
      //    own start and end dates still bound admission.
      // Open for the owner: the wording of that 403, and whether to cap stale age.
      if (this.entry?.window) this.entry = { window: this.entry.window, fetchedAt: now };
      return;
    }

    this.lastReadFailed = false;
    // A null here is the source's answer ("no active show"), so it is cached as such.
    this.entry = { window, fetchedAt: now };
  }

  /** True when the most recent refresh threw and no good window is being served, i.e. the
   *  null from `read` means "could not find out", not "no active show". */
  failedWithoutWindow(now: Date): boolean {
    return this.lastReadFailed && this.read(now) === null;
  }

  /** Returns the cached window only if an entry exists and is strictly younger than `ttlMs`
   *  at `now` — at or beyond the bound this returns null, never the stale entry, independent
   *  of whether `ensureFresh` was called first. */
  read(now: Date): ShowWindow | null {
    if (!this.entry) return null;
    if (now.getTime() - this.entry.fetchedAt.getTime() >= this.ttlMs) return null;
    return this.entry.window;
  }
}

const UTC_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Accepts ONLY a string carrying an explicit UTC offset designator (`Z` or `±HH:MM`) and
 * returns the parsed instant. Rejects (returns null) non-strings, date-only strings, any
 * datetime string with no offset designator, and anything that fails to parse to a valid
 * instant. See the golden README's "Timezone posture" — this project's server runs in SAST
 * (UTC+2); a bare, offset-less datetime string would otherwise silently parse in local time.
 */
export function parseUtcDatetime(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  if (!UTC_DATETIME_PATTERN.test(value)) return null;

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

/**
 * Builds a `ShowWindow` from a show document's raw `startDate`/`endDate` fields, or `null`
 * on a null/undefined `fields` object, a missing `startDate`, a missing `endDate`, or either
 * field failing `parseUtcDatetime`.
 */
export function buildShowWindow(
  fields: { startDate?: unknown; endDate?: unknown } | null | undefined
): ShowWindow | null {
  if (!fields) return null;

  const startDate = parseUtcDatetime(fields.startDate);
  const endDate = parseUtcDatetime(fields.endDate);
  if (!startDate || !endDate) return null;

  return { startDate, endDate };
}

interface ActiveShowWindowDoc extends ShowActivationFields {
  startDate?: unknown;
  endDate?: unknown;
}

/**
 * The production `ShowWindowSource`. Queries every `show` document's `_id`/`active`/
 * `startDate`/`endDate`, resolves the active one via the EXISTING, already-proven
 * `resolveActiveShow()` (reused, not reimplemented), then `buildShowWindow()`s that
 * document's date fields. A Sanity fetch error is logged and rethrown (null means only "no
 * active show"); `ShowWindowCache.ensureFresh` catches it. Deliberately takes no `showId` argument — see the golden README's "Why
 * `showId` is not a Sanity `_id`": there is exactly one active show at a time by
 * construction, and the Firestore `showId` scoping value has no Sanity-`_id` counterpart to
 * look up by.
 */
export const fetchActiveShowWindow: ShowWindowSource = async () => {
  if (!client) return null;

  try {
    const shows =
      (await client.fetch<ActiveShowWindowDoc[]>(activeShowWindowQuery)) ?? [];
    const activeShowId = resolveActiveShow(shows);
    if (!activeShowId) return null;

    const activeShow = shows.find((show) => show._id === activeShowId) ?? null;
    return buildShowWindow(activeShow);
  } catch (error) {
    console.error('[show-window-lookup] fetchActiveShowWindow failed', {
      operation: 'fetchActiveShowWindow',
      error,
    });
    // Rethrown so ShowWindowCache can tell a failed read from "no active show".
    throw error;
  }
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CHOSEN_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// South Africa does not observe DST, so SAST is always a fixed UTC+2 offset.
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;

function toUtcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * F5 (ticketing-f5-day-attendees) — inclusive list of calendar days (SAST-local,
 * 'YYYY-MM-DD') spanning `window.startDate`..`window.endDate`. Pure: the entire output is
 * derived from `window` alone. Walks whole SAST calendar days (via each day's midnight,
 * recovered by shifting each UTC instant by SAST_OFFSET_MS before reading its UTC calendar
 * day) rather than dividing the millisecond span by MS_PER_DAY, so a window whose start/end
 * times aren't both exactly midnight still yields the correct calendar-day count.
 */
export function computeShowDays(window: ShowWindow): string[] {
  const days: string[] = [];
  const startSast = new Date(window.startDate.getTime() + SAST_OFFSET_MS);
  const endSast = new Date(window.endDate.getTime() + SAST_OFFSET_MS);
  let cursor = Date.UTC(
    startSast.getUTCFullYear(),
    startSast.getUTCMonth(),
    startSast.getUTCDate()
  );
  const last = Date.UTC(
    endSast.getUTCFullYear(),
    endSast.getUTCMonth(),
    endSast.getUTCDate()
  );

  while (cursor <= last) {
    days.push(toUtcDayString(new Date(cursor)));
    cursor += MS_PER_DAY;
  }

  return days;
}

/**
 * F5 (ticketing-f5-day-attendees) — true iff `chosenDay` is one of
 * `computeShowDays(window)`'s entries. False for a malformed string (never throws) and
 * false for a syntactically valid date outside the window, including both boundaries'
 * immediate neighbours.
 */
export function isValidChosenDay(chosenDay: string, window: ShowWindow): boolean {
  if (!CHOSEN_DAY_PATTERN.test(chosenDay)) return false;
  return computeShowDays(window).includes(chosenDay);
}

let productionShowWindowCache: ShowWindowCache | null = null;

/** Module-level singleton backed by `fetchActiveShowWindow` — the TTL bound must apply
 *  ACROSS requests in one server process, not reset per request. */
export function getProductionShowWindowCache(): ShowWindowCache {
  if (!productionShowWindowCache) {
    productionShowWindowCache = new ShowWindowCache(fetchActiveShowWindow);
  }
  return productionShowWindowCache;
}

/**
 * The one function route code calls. Awaits `deps?.cache?.ensureFresh(now)` (or the
 * production singleton's `ensureFresh(now)` when no override is injected), then returns a
 * SYNCHRONOUS closure — `lib/admin-auth.ts`'s own `ShowWindowLookup` type, reused, never
 * redeclared — that, called with any showId OTHER than the `showId` this function was given,
 * returns null regardless of what the cache holds. See the golden README's "Why `showId` is
 * not a Sanity `_id`": `showId` is the Firestore role-scoping value
 * (`lib/tickets-constants.ts`'s `NATIONAL_SHOW_ID`), never a Sanity document `_id`.
 */
export async function resolveShowWindowLookup(
  showId: string,
  now: Date,
  deps?: { cache?: ShowWindowCache }
): Promise<ShowWindowLookup> {
  const cache = deps?.cache ?? getProductionShowWindowCache();
  await cache.ensureFresh(now);

  return (queryShowId: string): ShowWindow | null => {
    if (queryShowId !== showId) return null;
    return cache.read(now);
  };
}

/**
 * Strict variant for door check-in only. Identical to `resolveShowWindowLookup`, except it
 * throws when the source failed and no good window is held, so the caller can answer with its
 * retryable infrastructure error instead of refusing a valid ticket as "not a show day".
 * Capability and page guards keep the non-throwing variant, which fails closed to "no window".
 */
export async function resolveShowWindowLookupStrict(
  showId: string,
  now: Date,
  deps?: { cache?: ShowWindowCache }
): Promise<ShowWindowLookup> {
  const cache = deps?.cache ?? getProductionShowWindowCache();
  const lookup = await resolveShowWindowLookup(showId, now, { cache });
  if (cache.failedWithoutWindow(now)) throw new Error('Show window unavailable');
  return lookup;
}
