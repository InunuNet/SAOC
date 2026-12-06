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
  /** Ticket type slug to catalogue title; absent on a list stored before titles existed. */
  typeTitles?: Record<string, string>;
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

/** What every store read starts from: the list, the signed-out marker and `offlineOffDay` (O1). */
export interface StoredState {
  /** null when `signedOut` is set, or the stored list is absent or invalid. */
  meta: StoredListMeta | null;
  signedOut: boolean;
  offlineOffDay: string | null;
}

/** What a list apply is given. `signedOutAtStart`: the pull BEGAN with the signed-out marker (R7). */
export interface ApplyListInput {
  meta: StoredListMeta;
  entries: OfflineEntry[];
  full: boolean;
  signedOutAtStart: boolean;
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

/** The result of one offline scan. `cannot-decide` is not a refusal: the phone cannot know. */
export type OfflineScanResult =
  | { kind: 'admitted'; day: string; ticketType: string; firstAdmission: boolean; test?: true }
  | { kind: 'refused'; code: Exclude<Extract<OfflineDecision, { ok: false }>['code'], 'undecidable-offline'> }
  | { kind: 'cannot-decide'; clockWarning?: true }
  | { kind: 'storage-failed'; failure: StoreFailureKind };

/** A scan built before the transaction (O1 to O6). Memory only; `k` is a key, never a reference. */
export interface PreparedScan {
  eventId: string;
  k: string;
  scanProof: string;
  phoneNowMs: number;
  sessionUid: string;
  /** `listVersion(meta)` as read at O1. */
  version: string;
}

/** What `recordDecision` reads inside its own transaction. */
export interface DecisionSnapshot {
  meta: StoredListMeta | null;
  signedOut: boolean;
  offlineOffDay: string | null;
  /** `entries[k]`, validated. */
  entry: OfflineEntry | null;
  /** Every mark of `k`, sorted. */
  markedDays: string[];
}

/** What `recordDecision` writes: nothing, or the queue row, an admission's mark and `lastSeenMs`. */
export interface DecisionPlan {
  result: Exclude<OfflineScanResult, { kind: 'storage-failed' }>;
  write: null | {
    scan: QueuedScan;
    mark: { k: string; day: string } | null;
    lastSeenMs: number | null;
  };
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

/** Every method is ONE transaction; a rejection means nothing was written (StoreError, no scan data). */
export interface DoorLocalStore {
  /** The list (null while signed out), the signed-out marker and `offlineOffDay`. */
  readState(): Promise<StoredState>;
  /**
   * ONE readwrite transaction over meta, entries, marks and queue (O7 to O10): reads the snapshot,
   * asks `plan`, and writes what the plan says. List entries are never written.
   */
  recordDecision(
    prepared: PreparedScan,
    plan: (snapshot: DecisionSnapshot) => DecisionPlan
  ): Promise<OfflineScanResult>;
  /**
   * One transaction: header, entries, `lastParams`, `offlineOffDay` (R1) and, for a full list, the
   * marks older than 7 days. `full` clears the old entries first; a delta upserts by key. While the
   * signed-out marker is set it writes nothing and answers 'signed-out', unless the pull began with
   * the marker set (`signedOutAtStart`): then it clears the marker and applies (R7).
   */
  applyList(input: ApplyListInput): Promise<'applied' | 'signed-out'>;
  /** An admission the server itself recorded (online): the durable mark only, no queue row. */
  markAdmitted(k: string, day: string): Promise<void>;
  /** `offlineOffDay`: raised, never lowered (R3). */
  setOfflineOffDay(day: string): Promise<void>;
  /** Sets the sign-out marker. Only `applyList` of a pull that began with it clears it. */
  setSignedOut(): Promise<void>;
  /** Oldest first. */
  queuedScans(limit: number): Promise<QueuedScan[]>;
  queueSize(): Promise<number>;
  /** Called only for event ids the server acknowledged. */
  removeScans(eventIds: string[]): Promise<void>;
  /** The list header and the entries; the queue, marks, `lastParams`, `offlineOffDay` and device stay. */
  wipeList(): Promise<void>;
  readDeviceId(): Promise<string | null>;
  writeDeviceId(deviceId: string): Promise<void>;
}
