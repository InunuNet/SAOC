// What a door phone keeps on itself (offline-door-checkin spec B2, B8, B10) and the interface every
// storage backend implements. Privacy rule: nothing here identifies a person. An entry is the
// one-way key plus ticket type, status, chosen day and admitted days; a queued scan is the key, a
// proof, times and the staff uid. No booking reference, name, e-mail or phone is ever a field.
import type { OfflineEntry } from './decide';

/** The list's header: everything the manifest sends besides the entries, plus phone bookkeeping. */
export interface StoredListMeta {
  showId: string;
  salt: string;
  iterations: number;
  window: { startDate: string; endDate: string } | null;
  daySelectionTypes: string[];
  excludedDaysByType: Record<string, string[]>;
  testing: { on: boolean; startedAt: string; endsAt: string } | null;
  liveMode: boolean;
  /** Already capped by the phone (lib/door-offline/grant.ts); never later than the server said. */
  grantExpiresAt: string;
  /** The staff account the list was downloaded for. */
  uid: string;
  cursor: string;
  /** Server-signed stamp of this list; every queued scan carries the stamp it was decided on. */
  listStamp: string;
  complete: boolean;
  pending: number;
  /** SAST day (YYYY-MM-DD) of the last FULL download. */
  listDay: string;
  /** Server clock at the last good pull (ISO). */
  lastSyncServerAt: string;
  /** Server time minus phone time, from the last good answer. */
  clockOffsetMs: number;
}

/** One decided scan waiting for upload. `k` is a key, never a reference. */
export interface QueuedScan {
  eventId: string;
  k: string;
  outcome: string;
  day: string | null;
  deviceScannedAt: string;
  clockOffsetMs: number;
  scannedByUid: string;
  listStamp: string;
  scanProof: string;
}

export type StoreFailureKind = 'quota' | 'unavailable' | 'failed';

/** A storage failure the door page must show (spec B10); the message carries no scan data. */
export class StoreError extends Error {
  readonly kind: StoreFailureKind;

  constructor(kind: StoreFailureKind, cause?: unknown) {
    super(`door store ${kind}`);
    this.name = 'StoreError';
    this.kind = kind;
    if (cause !== undefined) this.cause = cause;
  }
}

export interface DoorLocalStore {
  readMeta(): Promise<StoredListMeta | null>;
  /** Replaces the header only (clock offset, grant) without touching entries or the queue. */
  writeMeta(meta: StoredListMeta): Promise<void>;
  getEntry(k: string): Promise<OfflineEntry | null>;
  /**
   * One transaction: header, and the entries. `full` clears the old entries first; a delta
   * upserts by key. Admissions still waiting in the queue are kept on the entry they belong to
   * (see entry-merge.ts), so a list that has not yet seen them cannot re-open a used ticket.
   */
  applyList(meta: StoredListMeta, entries: OfflineEntry[], full: boolean): Promise<void>;
  /**
   * One transaction: queue the scan and, for an admission, mark the CURRENT entry as admitted on
   * `scan.day`. `decided` is the entry as the decision saw it: only its key is used. The store
   * re-reads the current entry inside the transaction and never writes `decided` (or any whole
   * stale entry) back, so a void that arrived since the decision always wins. Resolves only after
   * the transaction completed; a rejection means NOTHING was written.
   */
  recordScan(scan: QueuedScan, decided: OfflineEntry | null): Promise<void>;
  /** Oldest first. */
  queuedScans(limit: number): Promise<QueuedScan[]>;
  queueSize(): Promise<number>;
  /** Called only for event ids the server acknowledged. */
  removeScans(eventIds: string[]): Promise<void>;
  /** List header and entries; the queue stays (spec B8). */
  wipeList(): Promise<void>;
  readDeviceId(): Promise<string | null>;
  writeDeviceId(deviceId: string): Promise<void>;
}
