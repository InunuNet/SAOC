// Builds the door-manifest response from a store. Firebase-free so it can be exercised with an
// in-memory store; the Firestore adapter is lib/door-offline/manifest-store.ts. Nothing here
// puts a name, e-mail, order, payment or booking reference in the output: every ticket goes
// through toManifestEntry, which builds {k,t,s,d,c,x} field by field.
import { deriveDoorKey } from './door-key';
import { signDoorListStamp } from './list-stamp';
import { toManifestEntry, type ManifestSourceTicket, type OfflineEntry } from './manifest-entry';
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import type { CheckinContext } from '../checkin-context';
import { paymentRecordVisibleIn, type DeployEnv } from '../deploy-env';

export const MANIFEST_SCHEMA = 'door-manifest/v1';
export const DEFAULT_KEY_ITERATIONS = 10_000;
/** Settlement writes purchasedAt from the app clock, so the delta looks this far behind. */
export const PURCHASED_AT_OVERLAP_MS = 5 * 60 * 1000;
export const GRANT_MAX_MS = 12 * 60 * 60 * 1000;
/**
 * Door keys derived in one request (about 10 ms each). Tickets beyond it are left for the next
 * call or for scripts/ops/backfill-door-keys.mts, so a request never runs for tens of seconds.
 */
export const MAX_KEYS_PER_REQUEST = 200;
/** Cursor that makes the next call a full list (it is older than any SAST day). */
const RESTART_CURSOR = new Date(0);

const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const GRANT_CUTOFF_SAST_HOUR = 2;
const HEX64 = /^[0-9a-f]{64}$/;

export interface DoorConfig {
  salt: string;
  iterations: number;
  /**
   * When the salt or iteration count last changed (doorConfig.paramsChangedAt, written with the
   * change or at creation). A phone whose cursor is older holds keys under the old parameters, so
   * it is answered with a full list. The Firestore store reports the field, else `createdAt`
   * (a document older than the field), else null (unknown: always a full list).
   */
  paramsChangedAt?: Date | null;
  /**
   * When the config was read. The cursor handed to the phone is never later than this, so a
   * salt change landing after the read has paramsChangedAt at or after the cursor and forces a
   * full list on the next request. Absent from stores that cannot report it.
   */
  readTime?: Date;
}

/** An opaque document version (a Firestore Timestamp in production); only compared and echoed. */
export interface StoreVersion {
  toMillis(): number;
}

export interface StoredTicket {
  id: string;
  data: ManifestSourceTicket & { doorKey?: unknown; doorKeyParams?: unknown };
  /** The document's Firestore updateTime as read: freshness for merging, and the write precondition. */
  updateTime?: StoreVersion;
}

export interface DoorKeyUpdate {
  id: string;
  /** The booking reference the key was derived from; a retry compares it to the stored one. */
  bookingRef?: string;
  doorKey: string;
  /** Which salt and iteration count produced `doorKey`; see doorKeyParamsOf. */
  doorKeyParams: string;
  /** Written only if the document still has this updateTime (never overwrite a newer write). */
  updateTime?: StoreVersion;
}

/** Testing header carried to the phone while the check-in testing switch is on (F2). */
export interface ManifestTesting {
  on: true;
  startedAt: string;
  endsAt: string;
}
/** Supplies the testing header for `serverNow`; null means testing is off (the safe default). */
export type TestingSource = (serverNow: Date) => Promise<ManifestTesting | null>;

/** Identity of the parameters a key was derived with: a key stored under another one is stale. */
export function doorKeyParamsOf(config: DoorConfig): string {
  return `${config.iterations}:${config.salt}`;
}

export interface StoreRead {
  /** Firestore read time of the query: the server's clock, never the phone's. */
  readTime: Date;
  tickets: StoredTicket[];
}

export interface SaveDoorKeysOptions {
  showId?: string;
  /** `rekeyed` maps a ticket id to the key written after its booking reference changed. */
  report?: { skipped: number; rekeyed?: Record<string, string> };
}

export interface ManifestStore {
  getOrCreateConfig(showId: string): Promise<DoorConfig>;
  /** HMAC key (hex) for the list stamp, created once per show. Never put in a response or log. */
  getOrCreateStampKey(showId: string): Promise<string>;
  readAll(showId: string): Promise<StoreRead>;
  readDelta(showId: string, cursor: Date, purchasedAfter: Date): Promise<StoreRead>;
  /**
   * Writes keys with a precondition. A ticket whose document changed since it was read, or whose
   * key parameters no longer match the current config, is skipped, never overwritten; the count
   * is added to `options.report.skipped`. `options.showId` names the config to re-read before each batch.
   */
  saveDoorKeys(updates: DoorKeyUpdate[], options?: SaveDoorKeysOptions): Promise<void>;
}

export interface ManifestResponse {
  schema: typeof MANIFEST_SCHEMA;
  full: boolean;
  /**
   * false when eligible tickets were left out of this response (key derivation cap). The phone
   * must upsert the entries, sync again at once, and keep its previous grant and "not on device"
   * decisions off until a response with `complete: true` is stored: an unknown key on an
   * incomplete list is "cannot decide offline", never "not a ticket".
   */
  complete: boolean;
  /** Eligible tickets still without a key (0 when `complete`). */
  pending: number;
  showId: string;
  serverNow: string;
  cursor: string;
  salt: string;
  iterations: number;
  window: { startDate: string; endDate: string } | null;
  daySelectionTypes: string[];
  excludedDaysByType: Record<string, string[]>;
  /** Ticket type slug to catalogue title, so the offline admit card can name the type. */
  typeTitles: Record<string, string>;
  testing: ManifestTesting | null;
  liveMode: boolean;
  grantExpiresAt: string;
  uid: string;
  /** Signed `serverNow` of this response (lib/door-offline/list-stamp.ts); phones echo it back. */
  listStamp: string;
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

function storedKey(ticket: StoredTicket, config: DoorConfig): string | null {
  const key = ticket.data.doorKey;
  if (typeof key !== 'string' || !HEX64.test(key)) return null;
  // A key without matching parameters (older salt or iteration count) counts as missing.
  return ticket.data.doorKeyParams === doorKeyParamsOf(config) ? key : null;
}

/** The door key of one booking reference under a show's key parameters. */
export function deriveTicketKey(ref: string, salt: string, iterations: number): Promise<string> {
  return deriveDoorKey(normalizeManualBookingRef(ref), salt, iterations);
}

export async function entriesWithKeys(
  tickets: StoredTicket[],
  config: DoorConfig,
  showId: string,
  liveMode: boolean,
  maxDerivations: number = Number.POSITIVE_INFINITY
): Promise<{ entries: OfflineEntry[]; backfill: DoorKeyUpdate[]; deferred: number }> {
  const byKey = new Map<string, OfflineEntry>();
  const backfill: DoorKeyUpdate[] = [];
  let deferred = 0;
  for (const ticket of tickets) {
    const ref = ticket.data.bookingRef;
    // Cheap pre-check so a non-storable ticket (other show, reserved, legacy ref) never costs a
    // PBKDF2 run; toManifestEntry stays the single authority on what a phone may hold.
    if (typeof ref !== 'string') continue;
    let key = storedKey(ticket, config);
    if (key === null) {
      if (toManifestEntry(ticket.data, '0'.repeat(64), { showId, liveMode }) === null) continue;
      if (backfill.length >= maxDerivations) {
        deferred += 1;
        continue;
      }
      key = await deriveTicketKey(ref, config.salt, config.iterations);
      backfill.push({
        id: ticket.id,
        bookingRef: ref,
        doorKey: key,
        doorKeyParams: doorKeyParamsOf(config),
        ...(ticket.updateTime ? { updateTime: ticket.updateTime } : {}),
      });
    }
    const entry = toManifestEntry(ticket.data, key, {
      showId,
      liveMode,
      keyed: storedKey(ticket, config) !== null,
    });
    if (entry !== null) byKey.set(entry.k, entry);
  }
  // Sorted by key (plain code-unit order; keys are lowercase hex): the order of entries must not
  // reveal when tickets were bought or updated, which is how the store returns them.
  const entries = [...byKey.values()].sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  return { entries, backfill, deferred };
}

/** Entries whose ticket got a new booking reference during the retry carry the key that was written. */
function applyRekeyed(
  entries: OfflineEntry[],
  backfill: DoorKeyUpdate[],
  rekeyed: Record<string, string>
): OfflineEntry[] {
  const newKeyByOld = new Map<string, string>();
  for (const update of backfill) {
    const next = rekeyed[update.id];
    if (next !== undefined) newKeyByOld.set(update.doorKey, next);
  }
  if (newKeyByOld.size === 0) return entries;
  return entries
    .map((entry) => ({ ...entry, k: newKeyByOld.get(entry.k) ?? entry.k }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
}

export interface BuildManifestInput {
  store: ManifestStore;
  context: CheckinContext;
  showId: string;
  serverNow: Date;
  since: string | null;
  /** The route passes the plan it already rate-limited on; absent, the build plans for itself. */
  plan?: ManifestPlan;
  liveMode: boolean;
  /** The request's environment: a beta or local list holds only that environment's tickets. */
  env?: DeployEnv;
  uid: string;
  /** Defaults to "testing off". The F2 wiring passes the resolved testing period here. */
  testing?: TestingSource;
  /** The environment's door-test entries (`z: true`); asked for only while `testing` is non-null. */
  testTickets?: (config: DoorConfig) => Promise<{ entries: OfflineEntry[]; complete: boolean }>;
}

/** What a request will be answered with: decided once, used by the rate limiter and the build. */
export interface ManifestPlan {
  config: DoorConfig;
  /** null means a FULL list is served; otherwise the delta starts from this cursor. */
  cursor: Date | null;
}

/**
 * Reads the door config and decides full or delta. Keys the phone holds were derived under older
 * parameters when its cursor predates `paramsChangedAt`: a delta cannot replace them, so the
 * answer is a full list (`full: true` tells the phone to replace its list, not merge). A config
 * whose `paramsChangedAt` is null (the store found neither that field nor `createdAt`) has an
 * unknown change time and always gets a full list. `undefined` (a store that does not report it)
 * never forces one.
 */
export async function planManifest(
  store: ManifestStore,
  showId: string,
  since: string | null,
  serverNow: Date
): Promise<ManifestPlan> {
  const config = await store.getOrCreateConfig(showId);
  const requested = parseSinceCursor(since, serverNow);
  const changedAt = config.paramsChangedAt;
  const forceFull =
    requested !== null && changedAt !== undefined && (changedAt === null || requested <= changedAt);
  return { config, cursor: forceFull ? null : requested };
}

function mergeSorted(real: OfflineEntry[], tests: OfflineEntry[]): OfflineEntry[] {
  const byKey = new Map<string, OfflineEntry>();
  for (const entry of [...real, ...tests]) byKey.set(entry.k, entry);
  return [...byKey.values()].sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
}

export async function buildManifest(input: BuildManifestInput): Promise<ManifestResponse> {
  const { store, context, showId, serverNow, liveMode, uid, env } = input;
  const plan = input.plan ?? (await planManifest(store, showId, input.since, serverNow));
  const { config } = plan;
  const cursorIn = plan.cursor;
  const stampKey = await store.getOrCreateStampKey(showId);
  const read =
    cursorIn === null
      ? await store.readAll(showId)
      : await store.readDelta(
          showId,
          cursorIn,
          new Date(cursorIn.getTime() - PURCHASED_AT_OVERLAP_MS)
        );
  // Beta and live share one project: a beta or local door list never carries a live ticket.
  const visible =
    env === undefined || env === 'live'
      ? read.tickets
      : read.tickets.filter((ticket) => paymentRecordVisibleIn(env, ticket.data.issuedInTestMode));
  const { entries: derived, backfill, deferred } = await entriesWithKeys(
    visible,
    config,
    showId,
    liveMode,
    MAX_KEYS_PER_REQUEST
  );
  // A paid ticket is never left out of the list. A key write skipped even after its retry only
  // costs that ticket an `unknown-at-sync` audit label if it is admitted offline; it is counted here.
  const report: { skipped: number; rekeyed: Record<string, string> } = { skipped: 0, rekeyed: {} };
  if (backfill.length > 0) await store.saveDoorKeys(backfill, { showId, report });
  if (report.skipped > 0) {
    console.warn('[door-manifest] door key writes skipped after retry:', { operation: 'manifest door keys', skipped: report.skipped });
  }
  const entries = applyRekeyed(derived, backfill, report.rekeyed);
  const testing = input.testing ? await input.testing(serverNow) : null;
  // Test entries ride only with the testing header: testing off never serves one (row M15).
  const testRead =
    testing !== null && input.testTickets ? await input.testTickets(config) : { entries: [], complete: true };
  const testEntries = testRead.entries;
  const allEntries = testEntries.length === 0 ? entries : mergeSorted(entries, testEntries);
  // Tickets still waiting for a key must come back on the next call: hand out a cursor that
  // re-selects them (the caller's own cursor, or one that forces a full list).
  // No config read time means a salt change between the two reads cannot be ruled out: hand out
  // the cursor that forces a full list next time, never the later ticket read time.
  const earliestRead =
    config.readTime === undefined
      ? RESTART_CURSOR
      : config.readTime < read.readTime
        ? config.readTime
        : read.readTime;
  const cursor = deferred === 0 ? earliestRead : (cursorIn ?? RESTART_CURSOR);
  return {
    schema: MANIFEST_SCHEMA,
    full: cursorIn === null,
    complete: deferred === 0 && testRead.complete,
    pending: deferred,
    showId,
    serverNow: serverNow.toISOString(),
    cursor: cursor.toISOString(),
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
    typeTitles: context.titleByType ?? {},
    // F2 supplies this and the `z` door-test entries (row M15); without a source the list never
    // carries test entries, which is the fail-closed answer.
    testing,
    liveMode,
    grantExpiresAt: grantExpiresAt(serverNow).toISOString(),
    uid,
    listStamp: signDoorListStamp(stampKey, showId, serverNow),
    entries: allEntries,
  };
}
