// The door phone's offline controller (spec B5): online-first scanning, the switch to offline, and
// the sync loop. Framework-free so it is tested with fakes; the React hook only forwards state.
// The queue is never discarded here: it leaves the phone only by a server acknowledgement.
import { clockJumped } from './clock';
import { scanOffline, type OfflineScanResult } from './offline-scan';
import {
  ONLINE_DELTA_MS,
  OFFLINE_PROBE_MS,
  backoffDelayMs,
  pullList,
  uploadQueue,
  type SyncDeps,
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
  | { via: 'offline'; result: OfflineScanResult };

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
  private probeSoon = false;
  /** Events the server rejected on their own: kept on the phone, not re-sent every round. */
  private readonly quarantine = new Set<string>();

  constructor(private readonly deps: ControllerDeps) {}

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
    this.lastWall = this.deps.now();
    this.lastMono = this.deps.monotonic();
    const persistent = await this.deps.requestPersistence().catch(() => false);
    this.update({ notPersistent: !persistent });
    await this.ensureDeviceId();
    await this.refreshFromStore();
    await this.tick();
  }

  stop(): void {
    this.stopped = true;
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
    let delay = this.state.mode === 'online' ? ONLINE_DELTA_MS : OFFLINE_PROBE_MS;
    try {
      this.checkClockJump();
      delay = await this.syncRound(delay);
    } catch (error) {
      this.update({ storageFailure: failureOf(error) });
      this.failures += 1;
      delay = backoffDelayMs(this.failures, this.state.listReady);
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
      const upload = await uploadQueue(this.deps, deviceId, this.quarantine);
      this.update({ signInNeeded: upload.kind === 'sign-in-needed' });
      if (upload.kind === 'rate-limited') uploadWaitMs = upload.retryAfterMs;
    }
    const pull = await pullList(this.deps, this.deps.sessionUid);
    switch (pull.kind) {
      case 'ok':
        this.failures = 0;
        this.update({ mode: 'online', clockWarning: false, storageFailure: null });
        return Math.max(ONLINE_DELTA_MS, uploadWaitMs);
      case 'rate-limited':
        return Math.max(defaultDelay, uploadWaitMs, pull.retryAfterMs);
      case 'unauthorized':
        this.update({ signInNeeded: true, mode: 'offline' });
        return Math.max(OFFLINE_PROBE_MS, uploadWaitMs);
      case 'clock-unusable':
        this.update({ clockWarning: true, mode: 'offline' });
        return Math.max(OFFLINE_PROBE_MS, uploadWaitMs);
      case 'offline':
        this.update({ mode: 'offline' });
        this.failures += 1;
        return Math.max(backoffDelayMs(this.failures, this.state.listReady), uploadWaitMs);
    }
  }

  /** The scan: the server first, then this phone when the server cannot be reached in time. */
  async scan(rawScan: string): Promise<ScanOutcome> {
    // ONE event id per scan: the online request and, if its answer is lost, the queued offline
    // event carry the same id, so the server recognises an admission it already applied.
    const eventId = this.deps.newId();
    if (this.state.mode === 'online') {
      const online = await this.scanOnline(rawScan, eventId);
      if (online !== null) return online;
      this.update({ mode: 'offline' });
    }
    const result = this.state.clockWarning
      ? ({ kind: 'cannot-decide' } as const)
      : await scanOffline({
          store: this.deps.store,
          rawScan,
          eventId,
          phoneNowMs: this.deps.now(),
          sessionUid: this.deps.sessionUid,
        });
    if (result.kind === 'storage-failed') this.update({ storageFailure: result.failure });
    await this.refreshFromStore();
    this.scheduleSoon();
    return { via: 'offline', result };
  }

  /** The online answer, or null when the server did not give a usable one (go offline). */
  private async scanOnline(rawScan: string, eventId: string): Promise<ScanOutcome | null> {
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
      if (response.status >= 500) return null;
      const body: unknown = await response.json().catch(() => undefined);
      return body === undefined ? null : { via: 'online', status: response.status, body };
    } catch {
      return null;
    } finally {
      this.deps.clearTimer(timer);
    }
  }

  /** The one scheduler: one pending timer at most; a new schedule always replaces the old one. */
  private schedule(delayMs: number): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    if (this.stopped) return;
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.tick();
    }, delayMs);
  }

  /** After going offline, probe soon instead of waiting out a long online interval. */
  private scheduleSoon(): void {
    if (this.stopped) return;
    // A round in flight schedules its own successor when it ends; it only needs to know.
    if (this.busy) this.probeSoon = true;
    else this.schedule(OFFLINE_PROBE_MS);
  }
}
