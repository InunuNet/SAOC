// What a door phone keeps on itself (offline-door-checkin spec B2, B8, B10) and the interface every
// storage backend implements. Privacy rule: nothing here identifies a person. An entry is the
// one-way key plus ticket type, status, chosen day and admitted days; a queued scan is the key, a
// proof, times and the staff uid. No booking reference, name, e-mail or phone is ever a field.
import type { OfflineDecision, OfflineEntry } from './decide';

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
  /** Already capped by the phone (R5: never past the end of the list's own SAST day). */
  grantExpiresAt: string;
  /** The staff account the list was downloaded for. */
  uid: string;
  cursor: string;
  /** Server-signed stamp of this list; every queued scan carries the stamp it was decided on. */
  listStamp: string;
  complete: boolean;
  pending: number;
  /** SAST day (YYYY-MM-DD) of the last FULL download; every delta of the list is of this day. */
  listDay: string;
  /** Server clock at the last good pull (ISO). */
  lastSyncServerAt: string;
  /** Server time minus phone time, from the last good answer. */
  clockOffsetMs: number;
  /**
   * The latest time this phone acted on (ms): the server's time at the last list apply, raised by
   * an offline admission. Written by nothing else (R2).
   */
  lastSeenMs: number;
}

/** What a list apply leaves besides the list: the key parameters and the day of that list (R1). */
export interface LastParams {
  /** `<iterations>:<salt>`, the same string as the server's doorKeyParamsOf. */
  params: string;
  day: string;
}

/** `signedOutAtStart`: the pull that applies BEGAN with the signed-out marker set (R7). */
export interface ApplyListOptions {
  signedOutAtStart: boolean;
}

/** The first store read of a pull: the list as `readMeta` gives it, and whether the marker was set. */
export interface PullStart {
  meta: StoredListMeta | null;
  signedOut: boolean;
}

/** What the offline decision starts from (O1): the list and the day offline decisions are off for. */
export interface DecisionState {
  meta: StoredListMeta | null;
  offlineOffDay: string | null;
}

/** Changes whenever the list is replaced, merged into or wiped; never when only bookkeeping moves. */
export function listVersion(meta: StoredListMeta): string {
  return [meta.salt, meta.iterations, meta.cursor, meta.listStamp, meta.lastSyncServerAt].join('|');
}

/** `<iterations>:<salt>` of a list (R1). */
export function paramsOf(meta: Pick<StoredListMeta, 'salt' | 'iterations'>): string {
  return `${meta.iterations}:${meta.salt}`;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** R3: a full list apply removes marks older than this many days before its day. */
export const MARK_KEEP_DAYS = 7;

/** True when `markDay` is more than 7 days before `listDay` (both YYYY-MM-DD). */
export function markIsExpired(markDay: string, listDay: string): boolean {
  const age = Date.parse(`${listDay}T00:00:00.000Z`) - Date.parse(`${markDay}T00:00:00.000Z`);
  return Number.isFinite(age) && age > MARK_KEEP_DAYS * MS_PER_DAY;
}

/**
 * R1: the `offlineOffDay` a list apply writes, or null for none. Only a FULL apply on the same SAST
 * day as the previous list, whose key parameters differ, turns offline decisions off for that day.
 */
export function offDayAfterApply(
  last: LastParams | null,
  next: StoredListMeta,
  full: boolean
): string | null {
  if (!full || last === null) return null;
  return last.params !== paramsOf(next) && last.day === next.listDay ? next.listDay : null;
}

/** The mark's primary key: the lookup key, a separator that cannot occur in it, and the day. */
export function markId(k: string, day: string): string {
  return `${k}|${day}`;
}

/**
 * A durable "admitted here" mark: lookup key and day only. It lives in its own store, written in
 * the same transaction as the admission, and no list merge, wipe or upload acknowledgement touches
 * it. Only a full list apply removes marks older than 7 days (R3).
 */
export interface DoorMark {
  id: string;
  k: string;
  day: string;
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

/**
 * Everything the decision transaction needs. `scan.outcome` and `scan.day` are placeholders: the
 * transaction writes the row with the outcome the decision gives (O9, O10).
 */
export interface DecisionRequest {
  k: string;
  /** `listVersion(meta)` of the list the phone's checks (O2 to O6) were made on. */
  version: string;
  sessionUid: string;
  /** effectiveNow of this scan (R2). */
  effectiveMs: number;
  scan: QueuedScan;
  /** Pure and synchronous: the day policy over the entry the transaction itself read. */
  decide: (entry: OfflineEntry | null, meta: StoredListMeta) => OfflineDecision;
}

/** `cannot-decide`: nothing was written. `decided`: the row (and for an admission the mark) is stored. */
export type DecisionOutcome =
  | { kind: 'cannot-decide' }
  | { kind: 'decided'; decision: OfflineDecision; entry: OfflineEntry | null };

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
  /** The list, or null when there is none, it is invalid, or the signed-out marker is set (R7). */
  readMeta(): Promise<StoredListMeta | null>;
  /** One read-only transaction: the list as `readMeta` gives it, and the signed-out marker. */
  readPullStart(): Promise<PullStart>;
  /** One read-only transaction: the list as `readMeta` gives it, and `offlineOffDay` (O1). */
  readDecisionState(): Promise<DecisionState>;
  /**
   * One transaction: header, entries, `lastParams`, `offlineOffDay` (R1) and, for a full list, the
   * marks older than 7 days. `full` clears the old entries first; a delta upserts by key. While the
   * signed-out marker is set it writes nothing, unless the pull began with the marker set
   * (`signedOutAtStart`): then it clears the marker and applies (R7).
   */
  applyList(
    meta: StoredListMeta,
    entries: OfflineEntry[],
    full: boolean,
    options: ApplyListOptions
  ): Promise<void>;
  /**
   * ONE readwrite transaction over meta, entries, marks and queue (O7 to O10). It re-reads the
   * list, the signed-out marker and `offlineOffDay`; if the phone may no longer decide on the list
   * of `request.version`, or the decision is undecidable, it writes nothing and answers
   * `cannot-decide`. A refusal writes the queue row; an admission writes the queue row, the mark
   * and `lastSeenMs`. A rejection means NOTHING was written. List entries are never written.
   */
  runDecision(request: DecisionRequest): Promise<DecisionOutcome>;
  /** An admission the server itself recorded (online): the durable mark only, no queue row. */
  markAdmitted(k: string, day: string): Promise<void>;
  /** `offlineOffDay`: raised, never lowered (R3). */
  setOfflineOffDay(day: string): Promise<void>;
  /**
   * Sign-out marker. While set, the list reads as absent and applyList writes nothing for a pull
   * that did not begin with it. The queue is never touched.
   */
  setSignedOut(signedOut: boolean): Promise<void>;
  /** Oldest first. */
  queuedScans(limit: number): Promise<QueuedScan[]>;
  /** Keys of the queued admissions of `day` (R4). */
  queuedAdmitKeys(day: string): Promise<string[]>;
  queueSize(): Promise<number>;
  /** Called only for event ids the server acknowledged. */
  removeScans(eventIds: string[]): Promise<void>;
  /** The list header and the entries; the queue, marks, `lastParams`, `offlineOffDay` and device stay. */
  wipeList(): Promise<void>;
  readDeviceId(): Promise<string | null>;
  writeDeviceId(deviceId: string): Promise<void>;
}
