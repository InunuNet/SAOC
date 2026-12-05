// One offline scan on the phone (spec B2, B9, B10; scanner v1 decision table O1 to O11). The raw
// scan (a booking reference) lives in memory only: it derives the key and the proof, and is never
// stored, queued or logged. "Admitted" is returned only after the one decision transaction
// completed; a failed write is a visible `storage-failed`, never an admission.
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import { sastDay } from '../checkin-day-policy';
import { decideOffline, type OfflineDecision, type OfflineEntry } from './decide';
import { deriveDoorKeys, doorScanProof } from './door-key';
import {
  listVersion,
  StoreError,
  type DoorLocalStore,
  type QueuedScan,
  type StoreFailureKind,
  type StoredListMeta,
} from './store';

export type OfflineScanResult =
  | { kind: 'admitted'; day: string; ticketType: string; firstAdmission: boolean }
  | { kind: 'refused'; code: Exclude<Extract<OfflineDecision, { ok: false }>['code'], 'undecidable-offline'> }
  // Not a refusal: the phone cannot know. The door asks online or by hand. Never queued.
  | { kind: 'cannot-decide'; clockWarning?: true }
  | { kind: 'storage-failed'; failure: StoreFailureKind };

export interface OfflineScanInput {
  store: DoorLocalStore;
  /** What the camera or the keyboard gave; memory only. */
  rawScan: string;
  /** Shared with the online attempt of the same scan, so the server de-duplicates. */
  eventId: string;
  /** Phone clock in ms; the stored server offset is added here, once per scan (R2). */
  phoneNowMs: number;
  /** The signed-in staff uid of this page. */
  sessionUid: string;
  /** The page's session flag set when an online mark failed and offlineOffDay could not be written (R3). */
  offlineOffThisSession: boolean;
}

/** A phone clock this far behind `lastSeenMs` is a clock someone set back (R2). */
export const CLOCK_BEHIND_TOLERANCE_MS = 5 * 60_000;

const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const CANNOT_DECIDE: OfflineScanResult = { kind: 'cannot-decide' };

function toDate(iso: string): Date {
  return new Date(iso);
}

/** effectiveNow of R2: the phone clock plus the last measured distance to the server. */
export function effectiveNowMs(meta: StoredListMeta, phoneNowMs: number): number {
  return phoneNowMs + meta.clockOffsetMs;
}

/** R5: the moment the list stops being usable: the grant, or the end of the list's own SAST day. */
function grantMs(meta: StoredListMeta): number {
  return Date.parse(meta.grantExpiresAt);
}

function decisionInput(meta: StoredListMeta, entry: OfflineEntry | null, effectiveMs: number) {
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

function clockIsBehind(meta: StoredListMeta, effectiveMs: number): boolean {
  return effectiveMs < meta.lastSeenMs - CLOCK_BEHIND_TOLERANCE_MS;
}

function storageFailure(error: unknown): OfflineScanResult {
  const failure: StoreFailureKind = error instanceof StoreError ? error.kind : 'failed';
  return { kind: 'storage-failed', failure };
}

/** O2 to O5: everything that can be checked on the header alone, in table order. */
function headerVerdict(
  state: { meta: StoredListMeta | null; offlineOffDay: string | null },
  input: OfflineScanInput,
  effectiveOf: (meta: StoredListMeta) => number
): OfflineScanResult | null {
  const { meta, offlineOffDay } = state;
  if (meta === null || meta.uid !== input.sessionUid) return CANNOT_DECIDE; // O2
  if (input.offlineOffThisSession || (offlineOffDay !== null && offlineOffDay >= meta.listDay)) {
    return CANNOT_DECIDE; // O3
  }
  const effectiveMs = effectiveOf(meta);
  if (clockIsBehind(meta, effectiveMs)) return { kind: 'cannot-decide', clockWarning: true }; // O4
  if (sastDay(new Date(effectiveMs)) !== meta.listDay && effectiveMs < grantMs(meta)) return CANNOT_DECIDE; // O5
  return null;
}

export async function scanOffline(input: OfflineScanInput): Promise<OfflineScanResult> {
  const { store, rawScan, eventId, phoneNowMs, sessionUid } = input;
  let state;
  try {
    state = await store.readDecisionState(); // O1
  } catch (error) {
    return storageFailure(error);
  }
  const verdict = headerVerdict(state, input, (meta) => effectiveNowMs(meta, phoneNowMs));
  if (verdict !== null) return verdict;
  const { meta } = state;
  if (meta === null) return CANNOT_DECIDE; // narrowed by headerVerdict; keeps the type honest
  const effectiveMs = effectiveNowMs(meta, phoneNowMs);

  let k: string;
  let scanProof: string;
  try {
    const keys = await deriveDoorKeys(normalizeManualBookingRef(rawScan), meta.salt, meta.iterations);
    k = keys.k;
    scanProof = await doorScanProof(keys.scanKey, eventId, k);
  } catch {
    return CANNOT_DECIDE; // O6
  }

  const scan: QueuedScan = {
    eventId,
    k,
    outcome: 'admit',
    day: null,
    deviceScannedAt: new Date(phoneNowMs).toISOString(),
    clockOffsetMs: meta.clockOffsetMs,
    scannedByUid: sessionUid,
    listStamp: meta.listStamp,
    scanProof,
  };
  try {
    const outcome = await store.runDecision({
      k,
      version: listVersion(meta),
      sessionUid,
      effectiveMs,
      scan,
      decide: (entry, stored) => decideOffline(decisionInput(stored, entry, effectiveMs)),
    }); // O7 to O10
    if (outcome.kind === 'cannot-decide') return CANNOT_DECIDE;
    const { decision, entry } = outcome;
    if (decision.ok) {
      return {
        kind: 'admitted',
        day: decision.day,
        ticketType: entry === null ? '' : entry.t,
        firstAdmission: decision.firstAdmission,
      };
    }
    if (decision.code === 'undecidable-offline') return CANNOT_DECIDE;
    return { kind: 'refused', code: decision.code };
  } catch (error) {
    return storageFailure(error); // O11
  }
}

/**
 * R4: true only when this phone's own queue holds an admission of this ticket for the list's day,
 * today is that day and the clock check passes. Any error means false, so the POST is sent.
 */
export async function queuedHere(
  store: DoorLocalStore,
  rawScan: string,
  phoneNowMs: number,
  sessionUid: string
): Promise<boolean> {
  try {
    const { meta } = await store.readDecisionState();
    if (meta === null || meta.uid !== sessionUid) return false;
    const effectiveMs = effectiveNowMs(meta, phoneNowMs);
    if (clockIsBehind(meta, effectiveMs) || sastDay(new Date(effectiveMs)) !== meta.listDay) return false;
    const { k } = await deriveDoorKeys(normalizeManualBookingRef(rawScan), meta.salt, meta.iterations);
    return (await store.queuedAdmitKeys(meta.listDay)).includes(k);
  } catch {
    return false;
  }
}

/**
 * R3: an admission the SERVER recorded (online 200) leaves the same durable mark an offline one
 * does, under the current key only. Key and day only; the reference is hashed and dropped.
 * 'skipped': no list for this account or a malformed day. 'failed': the write failed, so the caller
 * falls back to offlineOffDay and then to the session flag.
 */
export async function markOnlineAdmission(
  store: DoorLocalStore,
  rawScan: string,
  day: string,
  sessionUid: string
): Promise<'marked' | 'skipped' | 'failed'> {
  if (!DAY_SHAPE.test(day)) return 'skipped';
  try {
    const { meta } = await store.readDecisionState();
    if (meta === null || meta.uid !== sessionUid) return 'skipped';
    const { k } = await deriveDoorKeys(normalizeManualBookingRef(rawScan), meta.salt, meta.iterations);
    await store.markAdmitted(k, day);
    return 'marked';
  } catch {
    return 'failed';
  }
}
