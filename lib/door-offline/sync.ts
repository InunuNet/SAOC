// The phone's sync halves (spec B5, B8; scanner v1 R1, R5, R6): pull the list (full or delta) and
// upload the queue. Network, store and clocks are all injected so the loop is testable without a
// browser. Nothing here is allowed to throw for a network problem: a bad network is a result,
// "offline". A 401 or 403 is only REPORTED here; the controller runs the one signed-out path.
import { measureClockOffsetMs, offsetIsUsable } from './clock';
import { capGrant } from './grant';
import { parseManifest, type ParsedManifest } from './manifest-wire';
import { paramsOf, type DoorLocalStore, type QueuedScan, type StoredListMeta } from './store';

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
/** Requests one upload round may make; the rest waits for the next round (R6). */
export const MAX_UPLOAD_REQUESTS_PER_ROUND = 8;
/** R6: the next round waits at least this long after a 400/413 or a cap hit. */
export const UPLOAD_HOLD_MS = 120_000;
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MS_PER_SECOND = 1000;
const SAST_OFFSET_MS = 2 * 60 * 60 * 1000;
const ISO_DAY_LENGTH = 10;
/** The list's own SAST day ends at 22:00 UTC (R5). */
const SAST_DAY_END_UTC = 'T22:00:00.000Z';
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
  /** The request cap was reached with events left, or the server rejected a batch: hold, then go on. */
  | { kind: 'capped'; sent: number }
  | { kind: 'sign-in-needed'; sent: number }
  | { kind: 'forbidden'; sent: number }
  | { kind: 'rate-limited'; sent: number; retryAfterMs: number };

/**
 * The only thing that survives between upload rounds (R6): the batch size of probe mode and the
 * ids the server rejected on their own. Memory only; a reload starts normal and finds them again.
 */
export interface UploadState {
  /** UPLOAD_BATCH_SIZE normally; 1 after a rejected batch, doubling back up on every good request. */
  size: number;
  rejectedThisSession: Set<string>;
}

export function newUploadState(): UploadState {
  return { size: UPLOAD_BATCH_SIZE, rejectedThisSession: new Set() };
}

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

/** R5: the list is usable until the grant or the end of the list's own SAST day, whichever is first. */
function listGrantIso(manifest: ParsedManifest, listDay: string): string {
  const capped = capGrant(manifest.grantExpiresAtMs, manifest.serverNowMs);
  return new Date(Math.min(capped, Date.parse(`${listDay}${SAST_DAY_END_UTC}`))).toISOString();
}

function buildMeta(manifest: ParsedManifest, prior: StoredListMeta | null, clockOffsetMs: number): StoredListMeta {
  const listDay = manifest.full || prior === null ? sastDay(manifest.serverNowMs) : prior.listDay;
  return {
    showId: manifest.showId,
    salt: manifest.salt,
    iterations: manifest.iterations,
    window: manifest.window,
    daySelectionTypes: manifest.daySelectionTypes,
    excludedDaysByType: manifest.excludedDaysByType,
    testing: manifest.testing,
    liveMode: manifest.liveMode,
    grantExpiresAt: listGrantIso(manifest, listDay),
    uid: manifest.uid,
    cursor: manifest.cursor,
    listStamp: manifest.listStamp,
    complete: manifest.complete,
    pending: manifest.pending,
    listDay,
    lastSyncServerAt: new Date(manifest.serverNowMs).toISOString(),
    clockOffsetMs,
    lastSeenMs: manifest.serverNowMs, // R2: a list apply writes the server's own time
  };
}

/**
 * A delta continues the list this phone holds only if it is the same show, account, key parameters
 * and SAST day (R1, R5). Anything else is discarded and answered with one full pull.
 */
function deltaFits(manifest: ParsedManifest, prior: StoredListMeta | null): boolean {
  return (
    prior !== null &&
    manifest.showId === prior.showId &&
    manifest.uid === prior.uid &&
    paramsOf(manifest) === paramsOf(prior) &&
    sastDay(manifest.serverNowMs) === prior.listDay
  );
}

/** Ask for a delta only for this account's list on its own SAST day (R5). */
function wantsDelta(prior: StoredListMeta | null, sessionUid: string, nowMs: number): prior is StoredListMeta {
  return prior !== null && prior.uid === sessionUid && sastDay(nowMs + prior.clockOffsetMs) === prior.listDay;
}

/**
 * Pulls the manifest: a delta when the held list is this account's and still of today, a full list
 * otherwise. A delta that does not fit is discarded and the same round makes ONE full pull. A
 * `full: true` answer REPLACES the list and its salt and iterations. The apply is given whether the
 * pull BEGAN with the signed-out marker set (R7).
 */
export async function pullList(deps: SyncDeps, sessionUid: string): Promise<PullResult> {
  const start = await deps.store.readPullStart();
  return pullOnce(deps, sessionUid, start.meta, start.signedOut, false);
}

async function pullOnce(
  deps: SyncDeps,
  sessionUid: string,
  prior: StoredListMeta | null,
  signedOutAtStart: boolean,
  forceFull: boolean
): Promise<PullResult> {
  const signal = deps.signal; // the signal of THIS pull: a sign-out installs a new one for later
  const delta = !forceFull && wantsDelta(prior, sessionUid, deps.now());
  const url = delta ? `${MANIFEST_PATH}?since=${encodeURIComponent(prior.cursor)}` : MANIFEST_PATH;
  const startedAt = deps.now();
  const answer = await timedRequest(
    deps.fetchImpl,
    url,
    { method: 'GET', cache: 'no-store' },
    delta ? DELTA_TIMEOUT_MS : FULL_TIMEOUT_MS,
    (status) => status === 200,
    signal
  );
  const endedAt = deps.now();
  if (answer === null) return { kind: 'offline' };
  const { response } = answer;
  if (response.status === 401 || response.status === 403) return { kind: 'unauthorized', status: response.status };
  if (response.status === 429) return { kind: 'rate-limited', retryAfterMs: retryAfterMs(response, deps.now()) };
  if (response.status !== 200) return { kind: 'offline' };
  const manifest = parseManifest(answer.body);
  if (manifest === null) return { kind: 'offline' };
  const offset = measureClockOffsetMs(manifest.serverNowMs, startedAt, endedAt);
  if (!offsetIsUsable(offset)) return { kind: 'clock-unusable' };
  if (signal?.aborted) return { kind: 'offline' }; // signed out or leaving: write nothing
  if (!manifest.full && !deltaFits(manifest, prior)) {
    // Another show, account, key parameters or day: never merged. One full pull, in this round.
    return forceFull ? { kind: 'offline' } : pullOnce(deps, sessionUid, prior, signedOutAtStart, true);
  }
  const meta = buildMeta(manifest, manifest.full ? null : prior, offset);
  await deps.store.applyList(meta, manifest.entries, manifest.full, { signedOutAtStart });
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

/** Doubles the probe size after a good request, back up to the normal batch size (R6). */
function growProbe(state: UploadState): void {
  state.size = Math.min(state.size * 2, UPLOAD_BATCH_SIZE);
}

/**
 * One upload round (R6): at most MAX_UPLOAD_REQUESTS_PER_ROUND requests, oldest first, in batches
 * of `state.size`. A queued scan is removed only when the server named its eventId in `results`
 * with a decided outcome (spec B8). A batch the server rejects as a whole (400, 413) puts the next
 * rounds in probe mode: size 1, doubling back to 200; a rejection AT size 1 isolates that event in
 * `rejectedThisSession` (it stays on the phone, is not re-sent this session and never blocks the
 * good events). After a rejection or a cap hit the result is `capped`: the caller waits
 * UPLOAD_HOLD_MS before the next round.
 */
export async function uploadQueue(
  deps: SyncDeps,
  deviceId: string,
  state: UploadState = newUploadState()
): Promise<UploadResult> {
  let sent = 0;
  for (let requests = 0; requests < MAX_UPLOAD_REQUESTS_PER_ROUND; requests += 1) {
    const rejected = state.rejectedThisSession;
    const waiting = await deps.store.queuedScans(state.size + rejected.size);
    const batch = waiting.filter((scan) => !rejected.has(scan.eventId)).slice(0, state.size);
    if (batch.length === 0) return { kind: 'done', sent };
    const answer = await timedRequest(
      deps.fetchImpl,
      BATCH_PATH,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, events: batch.map(wireEvent) }),
      },
      UPLOAD_TIMEOUT_MS,
      (status) => status !== 429 && status !== 401 && status !== 403,
      deps.signal
    );
    if (answer === null) return { kind: 'offline', sent };
    const { response, body } = answer;
    if (response.status === 401) return { kind: 'sign-in-needed', sent };
    if (response.status === 403) return { kind: 'forbidden', sent };
    if (response.status === 429) return { kind: 'rate-limited', sent, retryAfterMs: retryAfterMs(response, deps.now()) };
    if (BATCH_REJECTED_STATUSES.includes(response.status)) {
      if (batch.length === 1) rejected.add(batch[0].eventId);
      state.size = 1;
      return { kind: 'capped', sent };
    }
    const acknowledged = acknowledgedIds(body, new Set(batch.map((scan) => scan.eventId)));
    if (acknowledged.length > 0) {
      await deps.store.removeScans(acknowledged);
      sent += acknowledged.length;
    }
    // A 5xx may still carry the results of the events processed before the fault (kept above).
    if (response.status !== 200 || acknowledged.length < batch.length) return { kind: 'offline', sent };
    growProbe(state);
  }
  return { kind: 'capped', sent };
}
