// One offline scan on the phone (spec B2, B9, B10). The raw scan (a booking reference) lives in
// memory only: it derives the key and the proof, and is never stored, queued or logged.
// "Admitted" is returned only after the queue transaction completed; a failed write is a visible
// `storage-failed`, never an admission.
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import { decideOffline, type OfflineDecision, type OfflineEntry } from './decide';
import { deriveDoorKeys, doorScanProof } from './door-key';
import { mergeEntry } from './entry-merge';
import {
  listVersion,
  StoreError,
  type DoorLocalStore,
  type QueuedScan,
  type RecordGuard,
  type RecordOutcome,
  type StoreFailureKind,
  type StoredListMeta,
} from './store';

export type OfflineScanResult =
  | { kind: 'admitted'; day: string; ticketType: string; firstAdmission: boolean }
  | { kind: 'refused'; code: Exclude<Extract<OfflineDecision, { ok: false }>['code'], 'undecidable-offline'> }
  // Not a refusal: the phone cannot know. The door asks online or by hand. Never queued.
  | { kind: 'cannot-decide' }
  | { kind: 'storage-failed'; failure: StoreFailureKind };

export interface OfflineScanInput {
  store: DoorLocalStore;
  /** What the camera or the keyboard gave; memory only. */
  rawScan: string;
  /** Shared with the online attempt of the same scan, so the server de-duplicates. */
  eventId: string;
  /** Phone clock in ms; the stored server offset is added here. */
  phoneNowMs: number;
  /** The signed-in staff uid of this page. */
  sessionUid: string;
  /** The page's own floor: the stored high-water mark advanced by monotonic time (ruling 2). */
  floorMs?: number;
  /** Online admissions whose mark could not be written yet; they still count (ruling 3). */
  memoryMarks?: readonly PendingMark[];
}

/** An admission mark (key and day only) held in memory until its write succeeds. */
export interface PendingMark {
  k: string;
  day: string;
}

function toDate(iso: string): Date {
  return new Date(iso);
}

/** A phone clock this far behind the high-water mark is a clock someone set back (ruling d). */
export const CLOCK_BEHIND_TOLERANCE_MS = 5 * 60_000;

function highWaterOf(meta: StoredListMeta): number {
  const mark = meta.highWaterMs;
  return typeof mark === 'number' && Number.isFinite(mark) ? mark : 0;
}

/** Effective time: the server-corrected phone time, never below the stored high-water mark. */
export function effectiveNowMs(meta: StoredListMeta, phoneNowMs: number, floorMs = 0): number {
  return Math.max(phoneNowMs + meta.clockOffsetMs, highWaterOf(meta), floorMs);
}

/** True when the corrected phone clock is more than 5 minutes behind what this phone already saw. */
export function clockBehindHighWater(meta: StoredListMeta, phoneNowMs: number, floorMs = 0): boolean {
  return phoneNowMs + meta.clockOffsetMs < Math.max(highWaterOf(meta), floorMs) - CLOCK_BEHIND_TOLERANCE_MS;
}

function decisionInput(meta: StoredListMeta, entry: Parameters<typeof decideOffline>[0]['entry'], effectiveMs: number) {
  return {
    entry,
    now: new Date(effectiveMs),
    window: meta.window
      ? { startDate: toDate(meta.window.startDate), endDate: toDate(meta.window.endDate) }
      : null,
    daySelectionTypes: meta.daySelectionTypes,
    excludedDaysByType: meta.excludedDaysByType,
    testing: meta.testing
      ? { on: meta.testing.on, startedAt: toDate(meta.testing.startedAt), endsAt: toDate(meta.testing.endsAt) }
      : null,
    grantExpiresAt: toDate(meta.grantExpiresAt),
    listComplete: meta.complete,
    listServerNow: toDate(meta.lastSyncServerAt),
  };
}

function storageFailure(error: unknown): OfflineScanResult {
  const failure: StoreFailureKind = error instanceof StoreError ? error.kind : 'failed';
  return { kind: 'storage-failed', failure };
}

/** A different account's list, or none at all, is never used to decide. */
function listUsable(meta: StoredListMeta | null, sessionUid: string): meta is StoredListMeta {
  return meta !== null && meta.uid === sessionUid;
}

/** The keys of the same normalised reference under every retired list's parameters (ruling 1). */
async function retiredKeys(store: DoorLocalStore, normalized: string): Promise<string[]> {
  const retired = await store.retiredParams();
  return Promise.all(
    retired.map(async (params) => (await deriveDoorKeys(normalized, params.salt, params.iterations)).k)
  );
}

/**
 * The entry with every day this phone marked for the ticket under ANY key it has had today: the old
 * list's keys (retired parameters) and marks still held in memory. A hit under either key counts.
 */
async function withRetiredMarks(
  store: DoorLocalStore,
  entry: OfflineEntry | null,
  oldKeys: string[],
  memoryMarks: readonly PendingMark[]
): Promise<OfflineEntry | null> {
  if (entry === null) return null;
  const days = new Set<string>();
  for (const key of oldKeys) for (const day of await store.markedDays(key)) days.add(day);
  for (const held of memoryMarks) if (held.k === entry.k || oldKeys.includes(held.k)) days.add(held.day);
  return days.size === 0 ? entry : mergeEntry(entry, [...days]);
}

/** Two passes: a list that changed under the first pass is read again once, never guessed at. */
const MAX_DECISION_PASSES = 2;

export async function scanOffline(input: OfflineScanInput): Promise<OfflineScanResult> {
  try {
    for (let pass = 0; pass < MAX_DECISION_PASSES; pass += 1) {
      const result = await decideOnce(input);
      if (result !== 'stale') return result;
    }
    return { kind: 'cannot-decide' };
  } catch (error) {
    return storageFailure(error);
  }
}

async function decideOnce(input: OfflineScanInput): Promise<OfflineScanResult | 'stale'> {
  const { store, rawScan, eventId, phoneNowMs, sessionUid } = input;
  const meta = await store.readMeta();
  if (!listUsable(meta, sessionUid)) return { kind: 'cannot-decide' };
  const normalized = normalizeManualBookingRef(rawScan);
  const { k, scanKey } = await deriveDoorKeys(normalized, meta.salt, meta.iterations);
  const entry = await withRetiredMarks(
    store,
    await store.getEntry(k),
    await retiredKeys(store, normalized),
    input.memoryMarks ?? []
  );
  const effectiveMs = effectiveNowMs(meta, phoneNowMs, input.floorMs);
  const decision = decideOffline(decisionInput(meta, entry, effectiveMs));
  if (!decision.ok && decision.code === 'undecidable-offline') {
    // An unknown key on an incomplete list: the same re-check as every other path, because a list
    // that arrived meanwhile may know the ticket. Decide again once, never guess.
    const again = await store.readMeta();
    return again !== null && listVersion(again) === listVersion(meta) ? { kind: 'cannot-decide' } : 'stale';
  }

  const scan: QueuedScan = {
    eventId,
    k,
    outcome: decision.ok ? 'admit' : decision.code,
    day: decision.ok ? decision.day : null,
    deviceScannedAt: new Date(phoneNowMs).toISOString(),
    clockOffsetMs: meta.clockOffsetMs,
    scannedByUid: sessionUid,
    listStamp: meta.listStamp,
    scanProof: await doorScanProof(scanKey, eventId, k),
  };
  if (!decision.ok) {
    const recorded = await recordRefusal(store, scan, { version: listVersion(meta), effectiveMs });
    // A refusal on a list that was replaced meanwhile (false "not on this phone") is decided again.
    return recorded === 'stale' ? 'stale' : { kind: 'refused', code: decision.code };
  }
  if (entry === null) return { kind: 'cannot-decide' }; // an admission always has an entry
  // The check and the write are ONE store transaction (it re-reads the entry and the list there).
  const outcome = await store.recordScan(scan, entry, { version: listVersion(meta), effectiveMs });
  if (outcome === 'stale') return 'stale';
  if (outcome === 'already-admitted') return { kind: 'refused', code: 'already-checked-in' };
  return {
    kind: 'admitted',
    day: decision.day,
    ticketType: entry.t,
    firstAdmission: decision.firstAdmission,
  };
}

/** A refusal is audit data: the answer on screen never depends on it being stored. */
async function recordRefusal(
  store: DoorLocalStore,
  scan: QueuedScan,
  guard: RecordGuard
): Promise<RecordOutcome> {
  try {
    return await store.recordScan(scan, null, guard);
  } catch {
    // Best effort by design (spec B10): the refusal is still shown; only its audit row is lost.
    return 'recorded';
  }
}

/**
 * An online scan of a ticket this phone already marked for the day is answered here, without
 * asking the server (ruling A). Only a mark can produce this answer; anything else is null.
 */
export async function localAlreadyCheckedIn(
  store: DoorLocalStore,
  rawScan: string,
  phoneNowMs: number,
  sessionUid: string,
  held: { floorMs?: number; memoryMarks?: readonly PendingMark[] } = {}
): Promise<OfflineScanResult | null> {
  const meta = await store.readMeta();
  if (!listUsable(meta, sessionUid)) return null;
  const normalized = normalizeManualBookingRef(rawScan);
  const { k } = await deriveDoorKeys(normalized, meta.salt, meta.iterations);
  const entry = await withRetiredMarks(
    store,
    await store.getEntry(k),
    await retiredKeys(store, normalized),
    held.memoryMarks ?? []
  );
  if (entry === null) return null;
  const decision = decideOffline(decisionInput(meta, entry, effectiveNowMs(meta, phoneNowMs, held.floorMs)));
  return !decision.ok && decision.code === 'already-checked-in'
    ? { kind: 'refused', code: 'already-checked-in' }
    : null;
}

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * An admission the SERVER recorded (online 200) leaves the same local mark an offline one does, under
 * the current key and under every retired one, so going offline or reloading before the next delta
 * cannot admit the ticket again. Key and day only; the reference is hashed and dropped. Returns the
 * marks whose write failed (empty when all are stored): the caller keeps them in memory and retries.
 */
export async function markOnlineAdmission(
  store: DoorLocalStore,
  rawScan: string,
  day: string,
  sessionUid: string
): Promise<{ failed: PendingMark[]; failure: StoreFailureKind | null }> {
  const none = { failed: [], failure: null };
  if (!DAY_SHAPE.test(day)) return none;
  const meta = await store.readMeta();
  if (!listUsable(meta, sessionUid)) return none;
  const normalized = normalizeManualBookingRef(rawScan);
  const { k } = await deriveDoorKeys(normalized, meta.salt, meta.iterations);
  const failed: PendingMark[] = [];
  let failure: StoreFailureKind | null = null;
  for (const key of [k, ...(await retiredKeys(store, normalized))]) {
    try {
      await store.markAdmitted(key, day);
    } catch (error) {
      failed.push({ k: key, day });
      failure = error instanceof StoreError ? error.kind : 'failed';
    }
  }
  return { failed, failure };
}
