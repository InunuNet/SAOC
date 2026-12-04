// Builds the door-manifest response from a store. Firebase-free so it can be exercised with an
// in-memory store; the Firestore adapter is lib/door-offline/manifest-store.ts. Nothing here
// puts a name, e-mail, order, payment or booking reference in the output: every ticket goes
// through toManifestEntry, which builds {k,t,s,d,c,x} field by field.
import { deriveDoorKey } from './door-key';
import { toManifestEntry, type ManifestSourceTicket, type OfflineEntry } from './manifest-entry';
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import type { CheckinContext } from '../checkin-context';

export const MANIFEST_SCHEMA = 'door-manifest/v1';
export const DEFAULT_KEY_ITERATIONS = 10_000;
/** Settlement writes purchasedAt from the app clock, so the delta looks this far behind. */
export const PURCHASED_AT_OVERLAP_MS = 5 * 60 * 1000;
export const GRANT_MAX_MS = 12 * 60 * 60 * 1000;

const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const GRANT_CUTOFF_SAST_HOUR = 2;
const HEX64 = /^[0-9a-f]{64}$/;

export interface DoorConfig {
  salt: string;
  iterations: number;
}

export interface StoredTicket {
  id: string;
  data: ManifestSourceTicket & { doorKey?: unknown };
}

export interface StoreRead {
  /** Firestore read time of the query: the server's clock, never the phone's. */
  readTime: Date;
  tickets: StoredTicket[];
}

export interface ManifestStore {
  getOrCreateConfig(showId: string): Promise<DoorConfig>;
  readAll(showId: string): Promise<StoreRead>;
  readDelta(showId: string, cursor: Date, purchasedAfter: Date): Promise<StoreRead>;
  saveDoorKeys(updates: { id: string; doorKey: string }[]): Promise<void>;
}

export interface ManifestResponse {
  schema: typeof MANIFEST_SCHEMA;
  full: boolean;
  showId: string;
  serverNow: string;
  cursor: string;
  salt: string;
  iterations: number;
  window: { startDate: string; endDate: string } | null;
  daySelectionTypes: string[];
  excludedDaysByType: Record<string, string[]>;
  testing: null;
  liveMode: boolean;
  grantExpiresAt: string;
  uid: string;
  entries: OfflineEntry[];
}

/** Midnight (00:00 SAST) that starts the SAST day containing `now`, as a UTC instant. */
export function startOfSastDay(now: Date): Date {
  const shifted = now.getTime() + SAST_OFFSET_MS;
  return new Date(shifted - (((shifted % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) - SAST_OFFSET_MS);
}

/** First 02:00 SAST strictly after `now`. */
export function nextGrantCutoff(now: Date): Date {
  const cutoffToday = startOfSastDay(now).getTime() + GRANT_CUTOFF_SAST_HOUR * 60 * 60 * 1000;
  return new Date(cutoffToday > now.getTime() ? cutoffToday : cutoffToday + MS_PER_DAY);
}

/** min(serverNow + 12 h, next 02:00 SAST): how long a phone may decide without a sync. */
export function grantExpiresAt(serverNow: Date): Date {
  const twelveHours = serverNow.getTime() + GRANT_MAX_MS;
  return new Date(Math.min(twelveHours, nextGrantCutoff(serverNow).getTime()));
}

/**
 * The cursor a delta may start from: absent, unparseable, in the future, or older than the start
 * of the current SAST day all mean "send a full list".
 */
export function parseSinceCursor(since: string | null, serverNow: Date): Date | null {
  if (since === null || since === '') return null;
  const parsed = new Date(since);
  const time = parsed.getTime();
  if (Number.isNaN(time) || time > serverNow.getTime()) return null;
  if (time < startOfSastDay(serverNow).getTime()) return null;
  return parsed;
}

function storedKey(ticket: StoredTicket): string | null {
  const key = ticket.data.doorKey;
  return typeof key === 'string' && HEX64.test(key) ? key : null;
}

export async function entriesWithKeys(
  tickets: StoredTicket[],
  config: DoorConfig,
  showId: string,
  liveMode: boolean
): Promise<{ entries: OfflineEntry[]; backfill: { id: string; doorKey: string }[] }> {
  const byKey = new Map<string, OfflineEntry>();
  const backfill: { id: string; doorKey: string }[] = [];
  for (const ticket of tickets) {
    const ref = ticket.data.bookingRef;
    // Cheap pre-check so a non-storable ticket (other show, reserved, legacy ref) never costs a
    // PBKDF2 run; toManifestEntry stays the single authority on what a phone may hold.
    if (typeof ref !== 'string') continue;
    let key = storedKey(ticket);
    if (key === null) {
      if (toManifestEntry(ticket.data, '0'.repeat(64), { showId, liveMode }) === null) continue;
      key = await deriveDoorKey(normalizeManualBookingRef(ref), config.salt, config.iterations);
      backfill.push({ id: ticket.id, doorKey: key });
    }
    const entry = toManifestEntry(ticket.data, key, { showId, liveMode });
    if (entry !== null) byKey.set(entry.k, entry);
  }
  return { entries: [...byKey.values()], backfill };
}

export interface BuildManifestInput {
  store: ManifestStore;
  context: CheckinContext;
  showId: string;
  serverNow: Date;
  since: string | null;
  liveMode: boolean;
  uid: string;
}

export async function buildManifest(input: BuildManifestInput): Promise<ManifestResponse> {
  const { store, context, showId, serverNow, liveMode, uid } = input;
  const config = await store.getOrCreateConfig(showId);
  const cursorIn = parseSinceCursor(input.since, serverNow);
  const read =
    cursorIn === null
      ? await store.readAll(showId)
      : await store.readDelta(
          showId,
          cursorIn,
          new Date(cursorIn.getTime() - PURCHASED_AT_OVERLAP_MS)
        );
  const { entries, backfill } = await entriesWithKeys(read.tickets, config, showId, liveMode);
  if (backfill.length > 0) await store.saveDoorKeys(backfill);
  return {
    schema: MANIFEST_SCHEMA,
    full: cursorIn === null,
    showId,
    serverNow: serverNow.toISOString(),
    cursor: read.readTime.toISOString(),
    salt: config.salt,
    iterations: config.iterations,
    window: context.window
      ? {
          startDate: context.window.startDate.toISOString(),
          endDate: context.window.endDate.toISOString(),
        }
      : null,
    daySelectionTypes: context.daySelectionTypes,
    excludedDaysByType: context.excludedDaysByType,
    // F2 (check-in testing switch) fills this and the `z` door-test entries (row M15). Until it
    // lands the list never carries test entries, which is the fail-closed answer.
    testing: null,
    liveMode,
    grantExpiresAt: grantExpiresAt(serverNow).toISOString(),
    uid,
    entries,
  };
}
