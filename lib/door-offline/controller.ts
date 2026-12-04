// The door phone's offline controller (spec B5): online-first scanning, the switch to offline, and
// the sync loop. Framework-free so it is tested with fakes; the React hook only forwards state.
// The queue is never discarded here: it leaves the phone only by a server acknowledgement.
import { clockJumped } from './clock';
import {
  clockBehindHighWater,
  localAlreadyCheckedIn,
  markOnlineAdmission,
  scanOffline,
  type OfflineScanResult,
  type PendingMark,
} from './offline-scan';
import {
  ONLINE_DELTA_MS,
  OFFLINE_PROBE_MS,
  UPLOAD_BATCH_SIZE,
  backoffDelayMs,
  handleSignedOut,
  pullList,
  uploadQueue,
  type SyncDeps,
  type UploadPlan,
} from './sync';
import { StoreError, type StoreFailureKind } from './store';

export const ONLINE_SCAN_TIMEOUT_MS = 5_000;
const CHECKIN_PATH = '/api/admin/checkin';
const DEVICE_ID_PREFIX = 'door-';

export type DoorMode = 'online' | 'offline';

export interface DoorState {
  mode: DoorMode;
  queued: number;
  /** Server clock of the last good pull (ISO), null before the first. */
  lastSyncAt: string | null;
  grantExpiresAt: string | null;
  listReady: boolean;
  storageFailure: StoreFailureKind | null;
  /** The browser refused to keep the data safe from eviction (spec B10). */
  notPersistent: boolean;
  signInNeeded: boolean;
  clockWarning: boolean;
}

export type ScanOutcome =
  | { via: 'online'; status: number; body: unknown }
  | { via: 'offline'; result: OfflineScanResult }
  // The scan was NOT decided and not queued: the door asks again (ruling b). `sign-in` = the
  // session ended (401/403); `busy` = the server asked to slow down (429 or a bare 4xx).
  | { via: 'none'; reason: 'sign-in' | 'busy' };

/** What the server's answer means for the scan (ruling b), decided from status and body alone. */
type OnlineAnswer =
  | { kind: 'decided'; status: number; body: unknown }
  | { kind: 'fallback' }
  | { kind: 'none'; reason: 'sign-in' | 'busy' };

const STATUS_SERVER_ERROR = 500;
const STATUS_RATE_LIMITED = 429;
const STATUS_UNAUTHORIZED = 401;
const STATUS_FORBIDDEN = 403;
const STATUS_CLIENT_ERROR = 400;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The admitted day of an online 200 admission, or null for anything else. */
function admittedDay(body: unknown): string | null {
  if (!isRecord(body) || body['success'] !== true) return null;
  const ticket = body['ticket'];
  return isRecord(ticket) && typeof ticket['day'] === 'string' ? ticket['day'] : null;
}

const runningControllers = new Set<DoorController>();

/** Sign-out: stops every controller of this page and aborts the requests it has in flight. */
export function stopAllDoorControllers(): void {
  for (const controller of [...runningControllers]) controller.stop();
}

export interface ControllerDeps extends SyncDeps {
  sessionUid: string;
  newId: () => string;
  /** Monotonic clock in ms (performance.now). */
  monotonic: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  requestPersistence: () => Promise<boolean>;
}

const INITIAL_STATE: DoorState = {
  mode: 'online',
  queued: 0,
  lastSyncAt: null,
  grantExpiresAt: null,
  listReady: false,
  storageFailure: null,
  notPersistent: false,
  signInNeeded: false,
  clockWarning: false,
};

function failureOf(error: unknown): StoreFailureKind {
  return error instanceof StoreError ? error.kind : 'failed';
}

export class DoorController {
  private state: DoorState = INITIAL_STATE;
  private listeners = new Set<(state: DoorState) => void>();
  private timer: unknown = null;
  private failures = 0;
  private stopped = true;
  private lastWall = 0;
  private lastMono = 0;
  private busy = false;
  /** This page's floor for effective time: the stored high-water mark advanced by monotonic time. */
  private floorMs = 0;
  private floorMono = 0;
  /** Online admissions whose local mark could not be written yet (key and day only), retried per tick. */
  private readonly memoryMarks = new Map<string, PendingMark>();
  private markFailure: StoreFailureKind = 'failed';
  private readonly uploadPlan: UploadPlan = { batchSize: UPLOAD_BATCH_SIZE };
  private probeSoon = false;
  /** Monotonic time before which no request may be made (Retry-After, backoff): never shortened. */
  private holdUntilMs = 0;
  /** Events the server rejected on their own: kept on the phone, not re-sent every round. */
  private readonly quarantine = new Set<string>();
  private abort = new AbortController();
  private readonly deps: ControllerDeps;
  /** Offline decisions run one at a time: a second scan waits for the first one's write. */
  private scanChain: Promise<unknown> = Promise.resolve();

  constructor(deps: ControllerDeps) {
    this.deps = { ...deps }; // own copy: the sign-out signal is set on it at start
  }

  getState(): DoorState {
    return this.state;
  }

  subscribe(listener: (state: DoorState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private update(patch: Partial<DoorState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.abort = new AbortController();
    this.deps.signal = this.abort.signal;
    this.deps.abortInFlight = () => {
      this.abort.abort();
      this.abort = new AbortController(); // later requests (a new sign-in) get a live signal
      this.deps.signal = this.abort.signal;
    };
    runningControllers.add(this);
    // The signed-out marker is NOT cleared here: only a successful authenticated list pull does.
    this.lastWall = this.deps.now();
    this.lastMono = this.deps.monotonic();
    const persistent = await this.deps.requestPersistence().catch(() => false);
    this.update({ notPersistent: !persistent });
    await this.ensureDeviceId();
    await this.refreshFromStore();
    await this.wipeUnusableList();
    await this.tick();
  }

  /**
   * A list that reads as absent (signed out, or a sign-out wipe that failed) is removed again here;
   * a failure shows in the storage-failure state. Until a successful authenticated pull the
   * stored-meta read gives null, so the leftover list is never used to decide (idb-store readMeta).
   */
  private async wipeUnusableList(): Promise<void> {
    try {
      if ((await this.deps.store.readMeta()) === null) await this.deps.store.wipeList();
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
  }

  private floorNowMs(): number {
    return this.floorMs === 0 ? 0 : this.floorMs + (this.deps.monotonic() - this.floorMono);
  }

  /** The floor only moves up: effective time keeps advancing with the monotonic clock (ruling 2). */
  private setFloor(ms: number): void {
    if (ms <= this.floorNowMs()) return;
    this.floorMs = ms;
    this.floorMono = this.deps.monotonic();
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    runningControllers.delete(this);
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  private async ensureDeviceId(): Promise<string | null> {
    try {
      const existing = await this.deps.store.readDeviceId();
      if (existing !== null) return existing;
      const created = `${DEVICE_ID_PREFIX}${this.deps.newId()}`;
      await this.deps.store.writeDeviceId(created);
      return created;
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
      return null;
    }
  }

  private async refreshFromStore(): Promise<void> {
    try {
      const [meta, queued] = await Promise.all([this.deps.store.readMeta(), this.deps.store.queueSize()]);
      const mine = meta !== null && meta.uid === this.deps.sessionUid;
      if (meta !== null && typeof meta.highWaterMs === 'number') this.setFloor(meta.highWaterMs);
      this.update({
        queued,
        listReady: mine,
        lastSyncAt: mine ? meta.lastSyncServerAt : null,
        grantExpiresAt: mine ? meta.grantExpiresAt : null,
      });
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
  }

  /** Notes a wall-clock change someone made by hand; only a fresh server answer clears it. */
  private checkClockJump(): void {
    const wall = this.deps.now();
    const mono = this.deps.monotonic();
    if (clockJumped(wall - this.lastWall, mono - this.lastMono)) this.update({ clockWarning: true });
    this.lastWall = wall;
    this.lastMono = mono;
  }

  /** One sync round: upload first (needs the session), then pull. Schedules the next round. */
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    this.probeSoon = false;
    this.holdUntilMs = 0;
    let delay = this.state.mode === 'online' ? ONLINE_DELTA_MS : OFFLINE_PROBE_MS;
    try {
      this.checkClockJump();
      await this.keepTimeAndMarks();
      delay = await this.syncRound(delay);
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
      this.failures += 1;
      delay = this.hold(backoffDelayMs(this.failures, this.state.listReady));
    } finally {
      // Whatever happened above, the round is over: release the lock, then schedule exactly once.
      this.busy = false;
      try {
        await this.refreshFromStore();
      } finally {
        this.schedule(this.probeSoon ? Math.min(delay, OFFLINE_PROBE_MS) : delay);
      }
    }
  }

  /**
   * Storage trouble here never stops the round: the pull and the upload still run, and an online
   * scan never depends on the store (ruling 8). The failure shows in the state.
   */
  private async keepTimeAndMarks(): Promise<void> {
    try {
      await this.raiseFloor(null);
      await this.retryMemoryMarks();
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
  }

  /** Time only moves forward on this phone: every round records the latest time it saw (ruling d). */
  private async raiseFloor(offsetMs: number | null): Promise<void> {
    const offset = offsetMs ?? (await this.deps.store.readMeta())?.clockOffsetMs ?? null;
    if (offset === null) return;
    const effective = Math.max(this.deps.now() + offset, this.floorNowMs());
    this.setFloor(effective);
    await this.deps.store.raiseHighWater(effective);
  }

  private async retryMemoryMarks(): Promise<void> {
    for (const [id, held] of [...this.memoryMarks]) {
      await this.deps.store.markAdmitted(held.k, held.day);
      this.memoryMarks.delete(id);
    }
  }

  private async syncRound(defaultDelay: number): Promise<number> {
    const deviceId = await this.ensureDeviceId();
    let uploadWaitMs = 0;
    if (deviceId !== null) {
      const upload = await uploadQueue(this.deps, deviceId, this.quarantine, this.uploadPlan);
      // Only a successful authenticated list pull clears signInNeeded (below), nothing earlier.
      if (upload.kind === 'sign-in-needed' || upload.kind === 'forbidden') this.update({ signInNeeded: true });
      if (upload.kind === 'rate-limited') uploadWaitMs = this.hold(upload.retryAfterMs);
      if (upload.kind === 'capped') {
        // The halving of a rejected batch goes on next round, on the normal schedule and backoff.
        this.failures += 1;
        uploadWaitMs = this.hold(backoffDelayMs(this.failures, this.state.listReady));
      }
    }
    const pull = await pullList(this.deps, this.deps.sessionUid);
    switch (pull.kind) {
      case 'ok':
        this.failures = 0;
        this.update({
          mode: 'online',
          clockWarning: false,
          signInNeeded: false,
          storageFailure: this.memoryMarks.size > 0 ? this.markFailure : null,
        });
        await this.raiseFloor(pull.meta.clockOffsetMs).catch((error: unknown) => {
          this.update({ storageFailure: failureOf(error) });
        });
        return Math.max(ONLINE_DELTA_MS, uploadWaitMs);
      case 'rate-limited':
        return this.hold(Math.max(defaultDelay, uploadWaitMs, pull.retryAfterMs));
      case 'unauthorized':
        this.update({ signInNeeded: true, mode: 'offline' });
        return this.hold(Math.max(OFFLINE_PROBE_MS, uploadWaitMs));
      case 'clock-unusable':
        // A bad clock reading is a warning, not a reason to stop scanning: scans still try the
        // server first and decide from the stored high-water mark (ruling d).
        this.update({ clockWarning: true });
        this.failures += 1;
        return this.hold(Math.max(backoffDelayMs(this.failures, this.state.listReady), uploadWaitMs));
      case 'offline':
        this.update({ mode: 'offline' });
        this.failures += 1;
        return this.hold(Math.max(backoffDelayMs(this.failures, this.state.listReady), uploadWaitMs));
    }
  }

  /** Records that no request may go out for `ms` (a backoff or a Retry-After); returns `ms`. */
  private hold(ms: number): number {
    this.holdUntilMs = Math.max(this.holdUntilMs, this.deps.monotonic() + ms);
    return ms;
  }

  /** The scan: the server first, then this phone when the server cannot be reached in time. */
  async scan(rawScan: string): Promise<ScanOutcome> {
    // ONE event id per scan: the online request and, if its answer is lost, the queued offline
    // event carry the same id, so the server recognises an admission it already applied.
    const eventId = this.deps.newId();
    // Online scanning never depends on the store: with no usable list or a failing store the
    // server is asked every time, however the offline mode was entered (ruling 8).
    const askServer = this.state.mode === 'online' || !this.state.listReady || this.state.storageFailure !== null;
    if (askServer) {
      const local = await this.markedHere(rawScan);
      if (local !== null) return { via: 'offline', result: local };
      const answer = await this.scanOnline(rawScan, eventId);
      if (answer.kind === 'decided') {
        await this.markOnline(rawScan, answer.body);
        return { via: 'online', status: answer.status, body: answer.body };
      }
      if (answer.kind === 'none') return this.undecided(answer.reason);
      this.update({ mode: 'offline' });
    }
    const result = await this.serialised(() => this.decideHere(rawScan, eventId));
    if (result.kind === 'storage-failed') this.update({ storageFailure: result.failure });
    await this.refreshFromStore();
    this.scheduleSoon();
    return { via: 'offline', result };
  }

  /** A ticket this phone already admitted for the day is answered here, never asked of the server. */
  private async markedHere(rawScan: string): Promise<OfflineScanResult | null> {
    try {
      return await localAlreadyCheckedIn(this.deps.store, rawScan, this.deps.now(), this.deps.sessionUid, {
        floorMs: this.floorNowMs(),
        memoryMarks: [...this.memoryMarks.values()],
      });
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
      return null; // storage trouble never blocks an online scan: the server decides
    }
  }

  /** Runs `work` after every earlier offline decision finished (the per-phone scan lock). */
  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const next = this.scanChain.then(work, work);
    this.scanChain = next.catch(() => undefined);
    return next;
  }

  private async decideHere(rawScan: string, eventId: string): Promise<OfflineScanResult> {
    const phoneNowMs = this.deps.now();
    await this.warnIfClockBehind(phoneNowMs);
    return scanOffline({
      store: this.deps.store,
      rawScan,
      eventId,
      phoneNowMs,
      sessionUid: this.deps.sessionUid,
      floorMs: this.floorNowMs(),
      memoryMarks: [...this.memoryMarks.values()],
    });
  }

  /** A phone clock set back behind what this phone already saw raises the warning (ruling d). */
  private async warnIfClockBehind(phoneNowMs: number): Promise<void> {
    try {
      const meta = await this.deps.store.readMeta();
      if (meta !== null && clockBehindHighWater(meta, phoneNowMs, this.floorNowMs())) this.update({ clockWarning: true });
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
  }

  /** The server admitted: leave the same local mark an offline admission leaves (R7). */
  private async markOnline(rawScan: string, body: unknown): Promise<void> {
    const day = admittedDay(body);
    if (day === null) return;
    try {
      const { failed, failure } = await markOnlineAdmission(this.deps.store, rawScan, day, this.deps.sessionUid);
      // The server's admission stands; the mark is kept in memory (key and day) and retried each tick.
      for (const held of failed) this.memoryMarks.set(`${held.k}|${held.day}`, held);
      if (failure !== null) {
        this.markFailure = failure;
        this.update({ storageFailure: failure });
      }
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
  }

  private async undecided(reason: 'sign-in' | 'busy'): Promise<ScanOutcome> {
    if (reason === 'sign-in') {
      // The session ended: the one signed-out path runs (abort, marker, wipe); the queue stays.
      this.update({ signInNeeded: true });
      await handleSignedOut(this.deps).catch((error: unknown) => {
        this.update({ storageFailure: failureOf(error) });
      });
      await this.refreshFromStore();
    }
    return { via: 'none', reason };
  }

  /** Ruling b: what each kind of answer means. Only an answer that DECIDED the scan is final. */
  private async scanOnline(rawScan: string, eventId: string): Promise<OnlineAnswer> {
    const controller = new AbortController();
    const timer = this.deps.setTimer(() => controller.abort(), ONLINE_SCAN_TIMEOUT_MS);
    const deviceId = await this.ensureDeviceId();
    try {
      const response = await this.deps.fetchImpl(CHECKIN_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookingRef: rawScan.trim(),
          eventId,
          ...(deviceId === null ? {} : { deviceId }),
        }),
        signal: controller.signal,
        credentials: 'same-origin',
      });
      const { status } = response;
      if (status === STATUS_UNAUTHORIZED || status === STATUS_FORBIDDEN) return { kind: 'none', reason: 'sign-in' };
      if (status === STATUS_RATE_LIMITED) return { kind: 'none', reason: 'busy' };
      if (status >= STATUS_SERVER_ERROR) return { kind: 'fallback' };
      const body: unknown = await response.json().catch(() => undefined);
      // The server saying it could not reach its own storage decided nothing, at any status.
      if (isRecord(body) && body['code'] === 'infra-error') return { kind: 'fallback' };
      if (body === undefined) {
        // 200 without a readable answer is a lost answer (go offline, same id); a bare 4xx is the
        // server declining the request (ask again, never decide here).
        return status >= STATUS_CLIENT_ERROR ? { kind: 'none', reason: 'busy' } : { kind: 'fallback' };
      }
      return { kind: 'decided', status, body };
    } catch {
      return { kind: 'fallback' };
    } finally {
      this.deps.clearTimer(timer);
    }
  }

  /** The one scheduler: one pending timer at most; a new schedule always replaces the old one. */
  private schedule(delayMs: number): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    if (this.stopped) return;
    // Never earlier than a pending Retry-After or backoff, whoever asked for the earlier time.
    const holdLeftMs = Math.max(0, this.holdUntilMs - this.deps.monotonic());
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.tick();
    }, Math.max(delayMs, holdLeftMs));
  }

  /** After going offline, probe soon instead of waiting out a long online interval. */
  private scheduleSoon(): void {
    if (this.stopped) return;
    // A round in flight schedules its own successor when it ends; it only needs to know.
    if (this.busy) this.probeSoon = true;
    else this.schedule(OFFLINE_PROBE_MS);
  }
}
