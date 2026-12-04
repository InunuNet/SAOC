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
  /**
   * Latest effective time this phone has acted on (ms). Effective time never goes below it, so a
   * clock set back by hand or lost on a reload cannot reopen a day or a grant. Absent = no floor.
   */
  highWaterMs?: number;
}

/** `clearSignedOut`: set only by a successful authenticated list pull; nothing else lifts the marker. */
export interface ApplyListOptions {
  clearSignedOut?: boolean;
}

/** What a recorded scan found when its transaction re-read the list. */
export type RecordOutcome = 'recorded' | 'already-admitted' | 'stale';

/** The list the decision was made on, and the time it was made at. */
export interface RecordGuard {
  /** `listVersion(meta)` as read before deciding; a different list now means `stale`. */
  version: string;
  effectiveMs: number;
}

/** Changes whenever the list is replaced, merged into or wiped; never when only bookkeeping moves. */
export function listVersion(meta: StoredListMeta): string {
  return [meta.salt, meta.iterations, meta.cursor, meta.listStamp, meta.lastSyncServerAt].join('|');
}

/**
 * A durable "admitted here" mark: lookup key and day only. It lives in its own store, written in
 * the same transaction as the admission, and no list merge or upload acknowledgement touches it.
 * It goes only when its day is before the list's day, or when the list's keys change (wipe).
 */
export interface DoorMark {
  id: string;
  k: string;
  day: string;
}

/**
 * The key parameters of a list that was replaced by one with a different salt or iterations. Its
 * marks stay readable under those parameters until the end of `day` (that list's SAST day), so a
 * ticket admitted under the old keys is still refused under the new ones. Parameters only, no data.
 */
export interface RetiredParams {
  salt: string;
  iterations: number;
  day: string;
}

/** Keeps the parameters that are still within their day, adds `prior`'s when they changed. */
export function nextRetired(
  retired: RetiredParams[],
  prior: Pick<StoredListMeta, 'salt' | 'iterations' | 'listDay'> | null,
  next: Pick<StoredListMeta, 'salt' | 'iterations' | 'listDay'>
): RetiredParams[] {
  const kept = retired.filter(
    (item) => item.day >= next.listDay && !(item.salt === next.salt && item.iterations === next.iterations)
  );
  if (prior === null || (prior.salt === next.salt && prior.iterations === next.iterations)) return kept;
  const known = kept.some((item) => item.salt === prior.salt && item.iterations === prior.iterations);
  return known || prior.listDay < next.listDay
    ? kept
    : [...kept, { salt: prior.salt, iterations: prior.iterations, day: prior.listDay }];
}

/** The mark's primary key: the lookup key, a separator that cannot occur in it, and the day. */
export function markId(k: string, day: string): string {
  return `${k}|${day}`;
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
  /** The entry with every marked day merged into `c` (a mark always counts as checked in). */
  getEntry(k: string): Promise<OfflineEntry | null>;
  /**
   * One transaction: header, and the entries. `full` clears the old entries first; a delta
   * upserts by key. Admissions still waiting in the queue are kept on the entry they belong to
   * (see entry-merge.ts), so a list that has not yet seen them cannot re-open a used ticket.
   */
  applyList(
    meta: StoredListMeta,
    entries: OfflineEntry[],
    full: boolean,
    options?: ApplyListOptions
  ): Promise<void>;
  /**
   * ONE readwrite transaction that decides whether the scan may be written. It re-reads the list
   * header and the CURRENT entry (`decided` gives only its key), and writes nothing unless:
   * the list is still the one decided on (`guard.version`), the entry is not void or gone, and
   * for an admission the day is not already on the entry. Otherwise it answers `stale` (decide
   * again) or `already-admitted`. A whole stale entry is never written back, so a void that
   * arrived since the decision always wins. Resolves only after the transaction completed; a
   * rejection means NOTHING was written.
   */
  recordScan(scan: QueuedScan, decided: OfflineEntry | null, guard?: RecordGuard): Promise<RecordOutcome>;
  /** An admission the server itself recorded (online): the same durable mark, no queue row. */
  markAdmitted(k: string, day: string): Promise<void>;
  /** Days this phone holds an admission mark for `k` (sorted); independent of the list entries. */
  markedDays(k: string): Promise<string[]>;
  /** Parameters of replaced lists whose marks still count today (see RetiredParams). */
  retiredParams(): Promise<RetiredParams[]>;
  /** Raises the stored high-water mark to `ms` (never lowers it). */
  raiseHighWater(ms: number): Promise<void>;
  /**
   * Sign-out marker. While set, the list reads as absent and applyList writes nothing, so a pull
   * that was in flight at sign-out cannot refill the phone. The queue is never touched.
   */
  setSignedOut(signedOut: boolean): Promise<void>;
  /** Oldest first. */
  queuedScans(limit: number): Promise<QueuedScan[]>;
  queueSize(): Promise<number>;
  /** Called only for event ids the server acknowledged. */
  removeScans(eventIds: string[]): Promise<void>;
  /** List header, entries and marks (their keys die with the list); the queue stays (spec B8). */
  wipeList(): Promise<void>;
  readDeviceId(): Promise<string | null>;
  writeDeviceId(deviceId: string): Promise<void>;
}
