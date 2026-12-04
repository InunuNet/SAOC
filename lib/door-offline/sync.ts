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
/** Requests one upload round may make, halving included; the rest waits for the next round. */
export const MAX_UPLOAD_REQUESTS_PER_ROUND = 8;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MS_PER_SECOND = 1000;
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const ISO_DAY_LENGTH = 10;
/** After a failure the server answered or timed out on: first retry waits one normal interval. */
const BACKOFF_BASE_MS = ONLINE_DELTA_MS;
/** With a list the failing request is a delta (60 an hour allowed): the normal interval is the cap. */
const BACKOFF_CAP_WITH_LIST_MS = ONLINE_DELTA_MS;
/** Without a list it is a full list (6 an hour allowed): the doubling runs on to half an hour. */
const BACKOFF_CAP_NO_LIST_MS = 30 * 60_000;
const MAX_BACKOFF_DOUBLINGS = 10;
const BATCH_REJECTED_STATUSES: readonly number[] = [400, 413];

export interface SyncDeps {
  store: DoorLocalStore;
  fetchImpl: typeof fetch;
  /** Phone clock in ms. */
  now: () => number;
  /** Aborts every request in flight (sign-out, page leaving). */
  signal?: AbortSignal;
  /** Aborts the requests in flight and installs a fresh signal for the next ones (sign-out). */
  abortInFlight?: () => void;
}

/**
 * The ONE signed-out path (401 or 403 from any route): abort what is in flight, set the signed-out
 * marker (the list reads as absent and nothing refills it), then wipe the list. The queue stays.
 * Both steps are always tried; a failure of either is thrown after the other ran.
 */
export async function handleSignedOut(deps: SyncDeps): Promise<void> {
  deps.abortInFlight?.();
  let failure: unknown;
  try {
    await deps.store.setSignedOut(true);
  } catch (error) {
    failure = error;
  }
  try {
    await deps.store.wipeList();
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) throw failure;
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
  /** The per-round request cap was reached with events left; the next round carries on. */
  | { kind: 'capped'; sent: number }
  | { kind: 'sign-in-needed'; sent: number }
  | { kind: 'forbidden'; sent: number }
  | { kind: 'rate-limited'; sent: number; retryAfterMs: number };

/**
 * Wait after `consecutiveFailures` failed pulls. With a list the first failure is probed again
 * quickly (a blip at the venue); from the second on it is the normal interval, doubling up to the
 * cap of what the failing request is allowed per hour (deltas 60, full lists 6). Never below the
 * 20 s offline probe, and a 429 is handled elsewhere: it always waits its Retry-After.
 */
export function backoffDelayMs(consecutiveFailures: number, hasList: boolean): number {
  if (hasList && consecutiveFailures <= 1) return OFFLINE_PROBE_MS;
  const doublings = Math.max(0, Math.min(consecutiveFailures - (hasList ? 2 : 1), MAX_BACKOFF_DOUBLINGS));
  const cap = hasList ? BACKOFF_CAP_WITH_LIST_MS : BACKOFF_CAP_NO_LIST_MS;
  return Math.min(BACKOFF_BASE_MS * 2 ** doublings, cap);
}

export function sastDay(ms: number): string {
  return new Date(ms + SAST_OFFSET_MS).toISOString().slice(0, ISO_DAY_LENGTH);
}

const RETRY_AFTER_SECONDS = /^\d+$/;

/** Retry-After as delay-seconds or an HTTP-date; anything unparseable (or past) gets the default. */
function retryAfterMs(response: Response, nowMs: number): number {
  const header = response.headers.get('Retry-After')?.trim() ?? '';
  if (RETRY_AFTER_SECONDS.test(header)) {
    const seconds = Number(header);
    return seconds > 0 ? seconds * MS_PER_SECOND : DEFAULT_RETRY_AFTER_MS;
  }
  const date = Date.parse(header);
  return Number.isFinite(date) && date > nowMs ? date - nowMs : DEFAULT_RETRY_AFTER_MS;
}

interface TimedAnswer {
  response: Response;
  /** The parsed JSON body, or undefined when it was not read or not JSON. */
  body: unknown;
}

/**
 * fetch AND body read under one deadline. A stalled body (headers arrived, bytes never do) is the
 * same as no answer: null. A network failure is null too, never a throw. `readBody` says for
 * which statuses the body is needed, so a stalled body on a 429 cannot hide the 429.
 */
async function timedRequest(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  readBody: (status: number) => boolean,
  parent?: AbortSignal
): Promise<TimedAnswer | null> {
  const controller = new AbortController();
  const abortWithParent = () => controller.abort();
  if (parent?.aborted) controller.abort();
  parent?.addEventListener('abort', abortWithParent);
  const expired = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('door sync timeout')));
  });
  expired.catch(() => undefined); // observed here; the race below is what acts on it
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal, credentials: 'same-origin' }),
      expired,
    ]);
    const body = readBody(response.status) ? await Promise.race([readJson(response), expired]) : undefined;
    return { response, body };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abortWithParent);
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
    // A good answer resets the floor to the server's own time (it may move back, ruling d).
    highWaterMs: manifest.serverNowMs,
  };
}

/** A delta only continues the list this phone holds; anything else needs a full download. */
function deltaFits(manifest: ParsedManifest, prior: StoredListMeta | null): boolean {
  return prior !== null && manifest.showId === prior.showId && manifest.uid === prior.uid;
}

function paramsDiffer(manifest: ParsedManifest, prior: StoredListMeta): boolean {
  return manifest.salt !== prior.salt || manifest.iterations !== prior.iterations;
}

/**
 * Pulls the manifest. A delta whenever a list for this staff member exists (a full list is rate
 * limited and heavy); a full list otherwise. A `full: true` answer REPLACES the list and its
 * salt and iterations, whichever was asked for.
 */
export async function pullList(deps: SyncDeps, sessionUid: string): Promise<PullResult> {
  const signal = deps.signal; // the signal of THIS pull: a sign-out installs a new one for later
  const prior = await deps.store.readMeta();
  const wantDelta = prior !== null && prior.uid === sessionUid;
  const url = wantDelta ? `${MANIFEST_PATH}?since=${encodeURIComponent(prior.cursor)}` : MANIFEST_PATH;
  const startedAt = deps.now();
  const answer = await timedRequest(
    deps.fetchImpl,
    url,
    { method: 'GET', cache: 'no-store' },
    wantDelta ? DELTA_TIMEOUT_MS : FULL_TIMEOUT_MS,
    (status) => status === 200,
    signal
  );
  const endedAt = deps.now();
  if (answer === null) return { kind: 'offline' };
  const { response } = answer;
  if (response.status === 401 || response.status === 403) {
    await handleSignedOut(deps); // spec B8: the list goes, the queue stays
    return { kind: 'unauthorized', status: response.status };
  }
  if (response.status === 429) return { kind: 'rate-limited', retryAfterMs: retryAfterMs(response, deps.now()) };
  if (response.status !== 200) return { kind: 'offline' };
  const manifest = parseManifest(answer.body);
  if (manifest === null) return { kind: 'offline' };
  const offset = measureClockOffsetMs(manifest.serverNowMs, startedAt, endedAt);
  if (!offsetIsUsable(offset)) return { kind: 'clock-unusable' };
  if (signal?.aborted) return { kind: 'offline' }; // signed out or leaving: write nothing
  if (!manifest.full && !deltaFits(manifest, prior)) {
    await deps.store.wipeList(); // a delta for another show or account cannot be merged
    return { kind: 'offline' };
  }
  if (!manifest.full && prior !== null && paramsDiffer(manifest, prior)) {
    // The key derivation changed: old keys no longer match. Drop the list (never the queue) and
    // ask for a full one at once; the full list carries every admission the server knows.
    await deps.store.wipeList();
    return pullList(deps, sessionUid);
  }
  const meta = buildMeta(manifest, prior, offset);
  await deps.store.applyList(meta, manifest.entries, manifest.full, { clearSignedOut: true });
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

/** The outcomes the batch route may give an event (interfaces.md, SyncConflict): each is a decision. */
const DECIDED_CONFLICTS: ReadonlySet<string> = new Set([
  'duplicate-upload',
  'unknown-at-sync',
  'wrong-show-at-sync',
  'already-applied',
  'void-at-sync',
  'test-at-sync',
  'duplicate-admit',
  'not_show_day-at-sync',
  'wrong_day-at-sync',
  'unpaid-at-sync',
  'unverified-time-at-sync',
  'no-scan-proof-at-sync',
]);
/** Plain status words of an applied event. Any other status word means the outcome is unknown. */
const APPLIED_STATUSES: ReadonlySet<string> = new Set(['applied', 'recorded']);

function isDecidedResult(item: { recorded?: unknown; conflict?: unknown; status?: unknown }): boolean {
  if (typeof item.recorded !== 'boolean') return false; // interfaces.md: only {recorded, conflict} is a decision
  const { conflict, status } = item;
  if (conflict !== undefined && conflict !== null && !(typeof conflict === 'string' && DECIDED_CONFLICTS.has(conflict))) {
    return false;
  }
  if (status === undefined) return true;
  return typeof status === 'string' && (APPLIED_STATUSES.has(status) || DECIDED_CONFLICTS.has(status));
}

/**
 * An event is acknowledged only by a result for that exact id whose outcome is a decided one: a
 * boolean `recorded`, a `conflict` that is null or one of the listed conflicts, and no status word
 * outside the decided ones. An unknown outcome, or a result for another id, keeps the event.
 */
function acknowledgedIds(body: unknown, sent: Set<string>): string[] {
  if (typeof body !== 'object' || body === null) return [];
  const results: unknown = (body as { results?: unknown }).results; // untrusted JSON, shape checked below
  if (!Array.isArray(results)) return [];
  const ids: string[] = [];
  for (const item of results) {
    if (typeof item !== 'object' || item === null) continue;
    const result = item as { eventId?: unknown; recorded?: unknown; conflict?: unknown; status?: unknown }; // untrusted JSON, each field checked below and in isDecidedResult
    if (typeof result.eventId === 'string' && sent.has(result.eventId) && isDecidedResult(result)) {
      ids.push(result.eventId);
    }
  }
  return ids;
}

interface UploadTally {
  sent: number;
  requests: number;
}

/** Kept between rounds, per phone store, when the caller passes no plan of its own. */
const PLANS = new WeakMap<object, UploadPlan>();

function planFor(store: object): UploadPlan {
  const known = PLANS.get(store);
  if (known !== undefined) return known;
  const fresh: UploadPlan = { batchSize: UPLOAD_BATCH_SIZE };
  PLANS.set(store, fresh);
  return fresh;
}

/** Kept by the caller between rounds: the batch size shrinks while the server rejects whole batches. */
export interface UploadPlan {
  batchSize: number;
}

type UploadStop = Exclude<UploadResult, { kind: 'done' }>;

/**
 * One request for `chunk`. Returns the reason to stop the whole upload, or null to carry on. A
 * batch the server rejects as a whole (400, 413) is halved until the bad event stands alone: the
 * good events are acknowledged and removed, the bad one is put in `quarantine` and stays on the
 * phone (it is never deleted without an acknowledgement, and still counts as unsent).
 */
async function uploadChunk(
  deps: SyncDeps,
  deviceId: string,
  chunk: QueuedScan[],
  quarantine: Set<string>,
  tally: UploadTally,
  plan: UploadPlan
): Promise<UploadStop | null> {
  if (tally.requests >= MAX_UPLOAD_REQUESTS_PER_ROUND) return { kind: 'capped', sent: tally.sent };
  tally.requests += 1;
  const answer = await timedRequest(
    deps.fetchImpl,
    BATCH_PATH,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, events: chunk.map(wireEvent) }),
    },
    UPLOAD_TIMEOUT_MS,
    (status) => status !== 429 && status !== 401 && status !== 403,
    deps.signal
  );
  if (answer === null) return { kind: 'offline', sent: tally.sent };
  const { response, body } = answer;
  if (response.status === 401 || response.status === 403) {
    await handleSignedOut(deps);
    return response.status === 401
      ? { kind: 'sign-in-needed', sent: tally.sent }
      : { kind: 'forbidden', sent: tally.sent };
  }
  if (response.status === 429) {
    return { kind: 'rate-limited', sent: tally.sent, retryAfterMs: retryAfterMs(response, deps.now()) };
  }
  if (BATCH_REJECTED_STATUSES.includes(response.status)) {
    if (chunk.length === 1) {
      quarantine.add(chunk[0].eventId);
      plan.batchSize = UPLOAD_BATCH_SIZE; // the poison event is isolated: the rest goes at full size
      return null;
    }
    const middle = Math.ceil(chunk.length / 2);
    plan.batchSize = Math.min(plan.batchSize, middle);
    for (const half of [chunk.slice(0, middle), chunk.slice(middle)]) {
      const stop = await uploadChunk(deps, deviceId, half, quarantine, tally, plan);
      if (stop !== null) return stop;
    }
    return null;
  }
  const acknowledged = acknowledgedIds(body, new Set(chunk.map((scan) => scan.eventId)));
  if (acknowledged.length > 0) {
    await deps.store.removeScans(acknowledged);
    tally.sent += acknowledged.length;
  }
  // A 5xx may still carry the results of the events processed before the fault (kept above).
  if (response.status !== 200 || acknowledged.length < chunk.length) return { kind: 'offline', sent: tally.sent };
  return null;
}

/**
 * Uploads the queue oldest first in batches. A queued scan is removed only when the server named
 * its eventId in `results`; every other outcome leaves it queued for the next try (spec B8).
 * `quarantine` holds events the server rejected on their own; the caller keeps it between rounds
 * so one bad event is not re-sent every round and never blocks the good events behind it.
 */
export async function uploadQueue(
  deps: SyncDeps,
  deviceId: string,
  quarantine: Set<string> = new Set(),
  plan: UploadPlan = planFor(deps.store)
): Promise<UploadResult> {
  const tally: UploadTally = { sent: 0, requests: 0 };
  for (let round = 0; round < MAX_UPLOAD_ROUNDS; round += 1) {
    const waiting = await deps.store.queuedScans(plan.batchSize + quarantine.size);
    const batch = waiting.filter((scan) => !quarantine.has(scan.eventId)).slice(0, plan.batchSize);
    if (batch.length === 0) {
      plan.batchSize = UPLOAD_BATCH_SIZE;
      return { kind: 'done', sent: tally.sent };
    }
    const stop = await uploadChunk(deps, deviceId, batch, quarantine, tally, plan);
    if (stop !== null) return stop;
  }
  return { kind: 'done', sent: tally.sent };
}
