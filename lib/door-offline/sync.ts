// The phone's sync halves (spec B5, B8): pull the list (full or delta) and upload the queue.
// Network, store and clocks are all injected so the loop is testable without a browser. Nothing
// here is allowed to throw for a network problem: a bad network is a result, "offline".
import { measureClockOffsetMs, offsetIsUsable } from './clock';
import { capGrant } from './grant';
import { parseManifest, type ParsedManifest } from './manifest-wire';
import type { DoorLocalStore, QueuedScan, StoredListMeta } from './store';

export const MANIFEST_PATH = '/api/admin/door/manifest';
export const BATCH_PATH = '/api/admin/door/offline-batch';
/** Spec B5: a delta that takes longer than this means the phone is effectively offline. */
export const DELTA_TIMEOUT_MS = 5_000;
/** A full list is thousands of entries on a venue network; it gets a longer, still bounded, wait. */
export const FULL_TIMEOUT_MS = 30_000;
export const UPLOAD_TIMEOUT_MS = 30_000;
/** Offline probe: a failed attempt never reaches the server, so this costs no database reads. */
export const OFFLINE_PROBE_MS = 20_000;
/**
 * Idle online delta. Deltas are limited to 60 an hour per account, and every delta costs
 * database reads: two minutes is 30 an hour, half the limit, so ten phones stay well inside the
 * free daily read allowance.
 */
export const ONLINE_DELTA_MS = 120_000;
export const UPLOAD_BATCH_SIZE = 200;
const MAX_UPLOAD_ROUNDS = 50;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MS_PER_SECOND = 1000;
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const ISO_DAY_LENGTH = 10;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 5 * 60_000;

export interface SyncDeps {
  store: DoorLocalStore;
  fetchImpl: typeof fetch;
  /** Phone clock in ms. */
  now: () => number;
}

export type PullResult =
  | { kind: 'ok'; full: boolean; meta: StoredListMeta }
  | { kind: 'offline' }
  | { kind: 'unauthorized'; status: 401 | 403 }
  | { kind: 'rate-limited'; retryAfterMs: number }
  | { kind: 'clock-unusable' };

export type UploadResult =
  | { kind: 'done'; sent: number }
  | { kind: 'offline'; sent: number }
  | { kind: 'sign-in-needed'; sent: number }
  | { kind: 'forbidden'; sent: number }
  | { kind: 'rate-limited'; sent: number; retryAfterMs: number };

/** Exponential back-off with a cap, for repeated failures of the same step. */
export function backoffDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 10));
  return Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_CAP_MS);
}

export function sastDay(ms: number): string {
  return new Date(ms + SAST_OFFSET_MS).toISOString().slice(0, ISO_DAY_LENGTH);
}

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * MS_PER_SECOND : DEFAULT_RETRY_AFTER_MS;
}

/** fetch with a hard timeout; a network failure or timeout is `null`, never a throw. */
async function timedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal, credentials: 'same-origin' });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined; // a captive-portal page or a cut body: treated as offline by the caller
  }
}

function buildMeta(
  manifest: ParsedManifest,
  prior: StoredListMeta | null,
  clockOffsetMs: number
): StoredListMeta {
  return {
    showId: manifest.showId,
    salt: manifest.salt,
    iterations: manifest.iterations,
    window: manifest.window,
    daySelectionTypes: manifest.daySelectionTypes,
    excludedDaysByType: manifest.excludedDaysByType,
    testing: manifest.testing,
    liveMode: manifest.liveMode,
    grantExpiresAt: new Date(capGrant(manifest.grantExpiresAtMs, manifest.serverNowMs)).toISOString(),
    uid: manifest.uid,
    cursor: manifest.cursor,
    listStamp: manifest.listStamp,
    complete: manifest.complete,
    pending: manifest.pending,
    listDay: manifest.full || prior === null ? sastDay(manifest.serverNowMs) : prior.listDay,
    lastSyncServerAt: new Date(manifest.serverNowMs).toISOString(),
    clockOffsetMs,
  };
}

/** A delta only continues the list this phone holds; anything else needs a full download. */
function deltaFits(manifest: ParsedManifest, prior: StoredListMeta | null): boolean {
  return prior !== null && manifest.showId === prior.showId && manifest.uid === prior.uid;
}

/**
 * Pulls the manifest. A delta whenever a list for this staff member exists (a full list is rate
 * limited and heavy); a full list otherwise. A `full: true` answer REPLACES the list and its
 * salt and iterations, whichever was asked for.
 */
export async function pullList(deps: SyncDeps, sessionUid: string): Promise<PullResult> {
  const prior = await deps.store.readMeta();
  const wantDelta = prior !== null && prior.uid === sessionUid;
  const url = wantDelta ? `${MANIFEST_PATH}?since=${encodeURIComponent(prior.cursor)}` : MANIFEST_PATH;
  const startedAt = deps.now();
  const response = await timedFetch(deps.fetchImpl, url, { method: 'GET', cache: 'no-store' }, wantDelta ? DELTA_TIMEOUT_MS : FULL_TIMEOUT_MS);
  const endedAt = deps.now();
  if (response === null) return { kind: 'offline' };
  if (response.status === 401 || response.status === 403) {
    await deps.store.wipeList(); // spec B8: the list goes, the queue stays
    return { kind: 'unauthorized', status: response.status };
  }
  if (response.status === 429) return { kind: 'rate-limited', retryAfterMs: retryAfterMs(response) };
  if (response.status !== 200) return { kind: 'offline' };
  const manifest = parseManifest(await readJson(response));
  if (manifest === null) return { kind: 'offline' };
  const offset = measureClockOffsetMs(manifest.serverNowMs, startedAt, endedAt);
  if (!offsetIsUsable(offset)) return { kind: 'clock-unusable' };
  if (!manifest.full && !deltaFits(manifest, prior)) {
    await deps.store.wipeList(); // a delta for another show or account cannot be merged
    return { kind: 'offline' };
  }
  const meta = buildMeta(manifest, prior, offset);
  await deps.store.applyList(meta, manifest.entries, manifest.full);
  return { kind: 'ok', full: manifest.full, meta };
}

function wireEvent(scan: QueuedScan): QueuedScan {
  return {
    eventId: scan.eventId,
    k: scan.k,
    outcome: scan.outcome,
    day: scan.day,
    deviceScannedAt: scan.deviceScannedAt,
    clockOffsetMs: scan.clockOffsetMs,
    scannedByUid: scan.scannedByUid,
    listStamp: scan.listStamp,
    scanProof: scan.scanProof,
  };
}

function acknowledgedIds(body: unknown, sent: Set<string>): string[] {
  if (typeof body !== 'object' || body === null) return [];
  const results: unknown = (body as { results?: unknown }).results; // untrusted JSON, shape checked below
  if (!Array.isArray(results)) return [];
  const ids: string[] = [];
  for (const item of results) {
    const id: unknown = typeof item === 'object' && item !== null ? (item as { eventId?: unknown }).eventId : undefined; // untrusted JSON, type checked on the next line
    if (typeof id === 'string' && sent.has(id)) ids.push(id);
  }
  return ids;
}

/**
 * Uploads the queue oldest first in batches. A queued scan is removed only when the server named
 * its eventId in `results`; every other outcome leaves it queued for the next try (spec B8).
 */
export async function uploadQueue(deps: SyncDeps, deviceId: string): Promise<UploadResult> {
  let sent = 0;
  for (let round = 0; round < MAX_UPLOAD_ROUNDS; round += 1) {
    const batch = await deps.store.queuedScans(UPLOAD_BATCH_SIZE);
    if (batch.length === 0) return { kind: 'done', sent };
    const ids = new Set(batch.map((scan) => scan.eventId));
    const response = await timedFetch(
      deps.fetchImpl,
      BATCH_PATH,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, events: batch.map(wireEvent) }),
      },
      UPLOAD_TIMEOUT_MS
    );
    if (response === null) return { kind: 'offline', sent };
    if (response.status === 401) return { kind: 'sign-in-needed', sent };
    if (response.status === 403) return { kind: 'forbidden', sent };
    if (response.status === 429) return { kind: 'rate-limited', sent, retryAfterMs: retryAfterMs(response) };
    const acknowledged = acknowledgedIds(await readJson(response), ids);
    if (acknowledged.length > 0) {
      await deps.store.removeScans(acknowledged);
      sent += acknowledged.length;
    }
    // A 5xx may still carry the results of the events processed before the fault (kept above).
    if (response.status !== 200 || acknowledged.length < batch.length) return { kind: 'offline', sent };
  }
  return { kind: 'done', sent };
}
