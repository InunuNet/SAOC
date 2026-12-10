// The door phone's offline controller (spec B5; scanner v1): online-first scanning, the switch to
// offline, and the sync loop. Framework-free so it is tested with fakes; the React hook only
// forwards state. The queue is never discarded here: it leaves the phone only by a server
// acknowledgement. The scan path follows the decision table N0 to N3 here and O1 to O11 in
// offline-scan.ts, each exit returning the table's result kind.
import { classifyDoorResponse } from '../door-auth-refusal';
import {
  markOnlineAdmission,
  queuedHere,
  scanOffline,
  type OfflineScanResult,
} from './offline-scan';
import {
  ONLINE_DELTA_MS,
  OFFLINE_PROBE_MS,
  UPLOAD_HOLD_MS,
  backoffDelayMs,
  pullList,
  uploadQueue,
  type SyncDeps,
} from './sync';
import { StoreError, type StoreFailureKind } from './store';
import { wipeWithRetry } from './wipe-retry';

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
  /** Offline decisions are off for today's list (key parameters changed, or a mark was not stored). */
  offlineOff: boolean;
  /** Catalogue titles by ticket type slug from the stored list; absent until a list carries them. */
  typeTitles?: Record<string, string>;
}

export type ScanOutcome =
  | { via: 'online'; status: number; body: unknown }
  | { via: 'offline'; result: OfflineScanResult }
  // The scan was NOT decided and not queued: the door asks again. `sign-in` = the session ended
  // (401/403); `busy` = the server asked to slow down (429 or a bare 4xx).
  | { via: 'none'; reason: 'sign-in' | 'busy' };

/** What the server's answer means for the scan (N3), decided from status and body alone. */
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

/** The check-in route always answers with a boolean `success`; any other JSON is not its answer. */
function isCheckInAnswer(body: unknown): boolean {
  return isRecord(body) && typeof body['success'] === 'boolean';
}

const runningControllers = new Set<DoorController>();

/** Sign-out: stops every controller of this page and aborts the requests it has in flight. */
export function stopAllDoorControllers(): void {
  for (const controller of [...runningControllers]) controller.stop();
}

export interface ControllerDeps extends SyncDeps {
  sessionUid: string;
  newId: () => string;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  requestPersistence: () => Promise<boolean>;
  /**
   * Runs on every signed-out path (401/403 in a pull, an upload or a scan) before the list is
   * wiped: forget the confirmed uid, purge the stored door shell and tell the other tabs.
   */
  onSignedOut?: () => Promise<void>;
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
  offlineOff: false,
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
  /** After a 401/403 the loop stops; a decided online answer restarts it with one tick. */
  private loopStopped = false;
  private busy = false;
  /** An online mark could not be stored and neither could `offlineOffDay`: off until the page reloads. */
  private offlineOffThisSession = false;
  private readonly rejectedThisSession = new Set<string>();
  private probeSoon = false;
  /** Phone-clock time before which no request may be made (Retry-After, backoff): never shortened. */
  private holdUntilMs = 0;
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
    this.loopStopped = false;
    this.abort = new AbortController();
    this.deps.signal = this.abort.signal;
    runningControllers.add(this);
    const persistent = await this.deps.requestPersistence().catch(() => false);
    this.update({ notPersistent: !persistent });
    await this.ensureDeviceId();
    await this.wipeUnusableList();
    await this.refreshFromStore();
    await this.tick();
  }

  /**
   * R7: a list that must not be used (the signed-out marker is set, or it belongs to another
   * account) is removed again here; a failure shows in the storage-failure state. Until a pull that
   * began with the marker applies, the stored-meta read gives null, so a leftover list never decides.
   */
  private async wipeUnusableList(): Promise<void> {
    try {
      const state = await this.deps.store.readState();
      const otherAccount = state.meta !== null && state.meta.uid !== this.deps.sessionUid;
      if (state.signedOut || otherAccount) await this.deps.store.wipeList();
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    runningControllers.delete(this);
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  /**
   * R7, the one signed-out path (any 401 or 403, and sign-out): abort what is in flight, set the
   * marker, wipe the list (never the queue, marks, key parameters, `offlineOffDay` or device) and
   * stop the loop. Scans still go online; a decided online answer restarts the loop.
   */
  private async enterSignedOut(): Promise<void> {
    this.loopStopped = true;
    this.abort.abort();
    this.abort = new AbortController(); // later requests (a new sign-in) get a live signal
    this.deps.signal = this.abort.signal;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    try {
      await this.deps.onSignedOut?.();
    } catch (error) {
      this.update({ storageFailure: failureOf(error) }); // the steps below still run
    }
    this.update({ signInNeeded: true });
    try {
      await this.deps.store.setSignedOut();
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
    if (!(await wipeWithRetry(this.deps.store))) this.update({ storageFailure: 'failed' });
    await this.refreshFromStore();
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
      const [{ meta, offlineOffDay }, queued] = await Promise.all([
        this.deps.store.readState(),
        this.deps.store.queueSize(),
      ]);
      const mine = meta !== null && meta.uid === this.deps.sessionUid;
      const offByDay = mine && offlineOffDay !== null && offlineOffDay >= meta.listDay;
      // B8: past the grant every offline scan is refused, so the list is no longer ready.
      const grantExpired = mine && this.deps.now() + meta.clockOffsetMs >= Date.parse(meta.grantExpiresAt);
      this.update({
        queued,
        listReady: mine && !grantExpired,
        lastSyncAt: mine ? meta.lastSyncServerAt : null,
        grantExpiresAt: mine ? meta.grantExpiresAt : null,
        ...(mine && meta.typeTitles ? { typeTitles: meta.typeTitles } : {}),
        offlineOff: offByDay || this.offlineOffThisSession,
      });
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
    }
  }

  /** One sync round: upload first (needs the session), then pull. Schedules the next round. */
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    this.probeSoon = false;
    this.holdUntilMs = 0;
    let delay = this.state.mode === 'online' ? ONLINE_DELTA_MS : OFFLINE_PROBE_MS;
    try {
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

  private async syncRound(defaultDelay: number): Promise<number> {
    const deviceId = await this.ensureDeviceId();
    let uploadWaitMs = 0;
    if (deviceId !== null) {
      const upload = await uploadQueue(this.deps, deviceId, this.rejectedThisSession);
      if (upload.kind === 'sign-in-needed' || upload.kind === 'forbidden') {
        await this.enterSignedOut();
        return OFFLINE_PROBE_MS;
      }
      if (upload.kind === 'rate-limited') uploadWaitMs = this.hold(upload.retryAfterMs);
      // R6: after a rejected batch or a cap hit the next round waits at least two minutes.
      if (upload.kind === 'capped') uploadWaitMs = this.hold(UPLOAD_HOLD_MS);
    }
    const pull = await pullList(this.deps, this.deps.sessionUid);
    switch (pull.kind) {
      case 'ok':
        this.failures = 0;
        this.update({ mode: 'online', clockWarning: false, signInNeeded: false, storageFailure: null });
        return Math.max(ONLINE_DELTA_MS, uploadWaitMs);
      case 'rate-limited':
        return this.hold(Math.max(defaultDelay, uploadWaitMs, pull.retryAfterMs));
      case 'unauthorized':
        await this.enterSignedOut();
        return OFFLINE_PROBE_MS;
      case 'clock-unusable':
        // An unusable offset is a failed pull: warn, back off (R2). Scans still try the server first.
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
    this.holdUntilMs = Math.max(this.holdUntilMs, this.deps.now() + ms);
    return ms;
  }

  /** N0: the server is asked whenever the phone's own answer could not be trusted. */
  private routeToServer(): boolean {
    const { mode, listReady, storageFailure, offlineOff, signInNeeded } = this.state;
    return mode === 'online' || !listReady || storageFailure !== null || offlineOff || signInNeeded;
  }

  /** The scan: the server first, then this phone when the server cannot be reached in time. */
  async scan(rawScan: string): Promise<ScanOutcome> {
    // ONE event id per scan: the online request and, if its answer is lost, the queued offline
    // event carry the same id, so the server recognises an admission it already applied.
    const eventId = this.deps.newId();
    if (this.routeToServer()) {
      // N1: a ticket this phone itself queued as admitted for today is answered here.
      if (await queuedHere(this.deps.store, rawScan, this.deps.now(), this.deps.sessionUid)) {
        return { via: 'offline', result: { kind: 'refused', code: 'already-checked-in' } };
      }
      const answer = await this.scanOnline(rawScan, eventId); // N2
      if (answer.kind === 'decided') return this.afterDecidedOnline(rawScan, answer); // N3e
      if (answer.kind === 'none') return this.undecided(answer.reason); // N3a, N3b, N3d
      this.update({ mode: 'offline' }); // N3c: the same eventId goes on to O1
    }
    const result = await this.serialised(() => this.decideHere(rawScan, eventId));
    if (result.kind === 'storage-failed') this.update({ storageFailure: result.failure });
    if (result.kind === 'cannot-decide' && result.clockWarning === true) this.update({ clockWarning: true });
    await this.refreshFromStore();
    this.scheduleSoon();
    return { via: 'offline', result };
  }

  /** Runs `work` after every earlier offline decision finished (the per-phone scan lock). */
  private serialised<T>(work: () => Promise<T>): Promise<T> {
    const next = this.scanChain.then(work, work);
    this.scanChain = next.catch(() => undefined);
    return next;
  }

  private decideHere(rawScan: string, eventId: string): Promise<OfflineScanResult> {
    // O3: the session flag is controller state, checked before scanOffline is called.
    if (this.offlineOffThisSession) return Promise.resolve({ kind: 'cannot-decide' });
    return scanOffline({
      store: this.deps.store,
      rawScan,
      eventId,
      phoneNowMs: this.deps.now(), // sampled once per scan (R2)
      sessionUid: this.deps.sessionUid,
    });
  }

  /** N3e: the server decided. Leave the online mark (R3) and restart a stopped loop with one tick. */
  private async afterDecidedOnline(
    rawScan: string,
    answer: { status: number; body: unknown }
  ): Promise<ScanOutcome> {
    await this.markOnline(rawScan, answer.body);
    if (this.loopStopped && !this.stopped) {
      this.loopStopped = false;
      void this.tick();
    }
    return { via: 'online', status: answer.status, body: answer.body };
  }

  /**
   * R3: the server admitted, so this phone leaves the same mark an offline admission leaves. If the
   * mark cannot be stored, offline decisions go off for that day (`offlineOffDay`), or for the
   * session when even that cannot be stored; the server's admission stands either way.
   */
  private async markOnline(rawScan: string, body: unknown): Promise<void> {
    const day = admittedDay(body);
    if (day === null) return;
    const marked = await markOnlineAdmission(this.deps.store, rawScan, day, this.deps.sessionUid);
    if (marked === 'marked' || marked === 'skipped') return;
    this.update({ storageFailure: marked });
    try {
      await this.deps.store.setOfflineOffDay(day);
    } catch {
      this.offlineOffThisSession = true;
    }
    await this.refreshFromStore();
  }

  private async undecided(reason: 'sign-in' | 'busy'): Promise<ScanOutcome> {
    if (reason === 'sign-in') await this.enterSignedOut(); // N3a
    return { via: 'none', reason };
  }

  /** What each kind of answer means (N3). Only an answer that DECIDED the scan is final. */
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
      if (status === STATUS_UNAUTHORIZED) return { kind: 'none', reason: 'sign-in' };
      if (status === STATUS_RATE_LIMITED) return { kind: 'none', reason: 'busy' };
      if (status >= STATUS_SERVER_ERROR) return { kind: 'fallback' };
      const body: unknown = await response.json().catch(() => undefined);
      // A 403 that carries its own ticket code (wrong_day, test_ticket) is the door's answer about
      // the ticket, not a lost session; only a bare or auth-coded 403 signs the phone out (#344).
      if (status === STATUS_FORBIDDEN && classifyDoorResponse(status, body) !== 'none') {
        return { kind: 'none', reason: 'sign-in' };
      }
      // The server saying it could not reach its own storage decided nothing, at any status.
      if (isRecord(body) && body['code'] === 'infra-error') return { kind: 'fallback' };
      if (body === undefined) {
        // 200 without a readable answer is a lost answer (go offline, same id); a bare 4xx is the
        // server declining the request (ask again, never decide here).
        return status >= STATUS_CLIENT_ERROR ? { kind: 'none', reason: 'busy' } : { kind: 'fallback' };
      }
      if (!isCheckInAnswer(body)) {
        // JSON that is not the check-in route's answer (a captive portal) decided nothing.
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
    if (this.stopped || this.loopStopped) return;
    // Never earlier than a pending Retry-After or backoff, whoever asked for the earlier time.
    const holdLeftMs = Math.max(0, this.holdUntilMs - this.deps.now());
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.tick();
    }, Math.max(delayMs, holdLeftMs));
  }

  /** After going offline, probe soon instead of waiting out a long online interval. */
  private scheduleSoon(): void {
    if (this.stopped || this.loopStopped) return;
    // A round in flight schedules its own successor when it ends; it only needs to know.
    if (this.busy) this.probeSoon = true;
    else this.schedule(OFFLINE_PROBE_MS);
  }
}
