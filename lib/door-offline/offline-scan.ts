// One offline scan on the phone (spec B2, B9, B10; scanner v1 decision table O1 to O11). The raw
// scan (a booking reference) lives in memory only: it derives the key and the proof, and is never
// stored, queued or logged. "Admitted" is returned only after the one decision transaction
// completed; a failed write is a visible `storage-failed`, never an admission.
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import { sastDay } from '../checkin-day-policy';
import { deriveDoorKeys, doorScanProof } from './door-key';
import { effectiveNowMs, planDecision } from './scan-plan';
import {
  listVersion,
  StoreError,
  type DoorLocalStore,
  type OfflineScanResult,
  type PreparedScan,
  type StoredListMeta,
  type StoredState,
  type StoreFailureKind,
} from './store';

export type { OfflineScanResult };
export { effectiveNowMs };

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

/** R5: the moment the list stops being usable: the grant, or the end of the list's own SAST day. */
function grantMs(meta: StoredListMeta): number {
  return Date.parse(meta.grantExpiresAt);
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
  state: Pick<StoredState, 'meta' | 'offlineOffDay'>,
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
  let state: StoredState;
  try {
    state = await store.readState(); // O1
  } catch (error) {
    return storageFailure(error);
  }
  const verdict = headerVerdict(state, input, (meta) => effectiveNowMs(meta, phoneNowMs));
  if (verdict !== null) return verdict;
  const { meta } = state;
  if (meta === null) return CANNOT_DECIDE; // narrowed by headerVerdict; keeps the type honest

  let prepared: PreparedScan;
  try {
    const keys = await deriveDoorKeys(normalizeManualBookingRef(rawScan), meta.salt, meta.iterations);
    const scanProof = await doorScanProof(keys.scanKey, eventId, keys.k);
    prepared = { eventId, k: keys.k, scanProof, phoneNowMs, sessionUid, version: listVersion(meta) };
  } catch {
    return CANNOT_DECIDE; // O6
  }
  try {
    return await store.recordDecision(prepared, (snapshot) => planDecision(snapshot, prepared)); // O7 to O10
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
    const { meta } = await store.readState();
    if (meta === null || meta.uid !== sessionUid) return false;
    const effectiveMs = effectiveNowMs(meta, phoneNowMs);
    if (clockIsBehind(meta, effectiveMs) || sastDay(new Date(effectiveMs)) !== meta.listDay) return false;
    const { k } = await deriveDoorKeys(normalizeManualBookingRef(rawScan), meta.salt, meta.iterations);
    const queued = await store.queuedScans(Infinity);
    return queued.some((scan) => scan.outcome === 'admit' && scan.day === meta.listDay && scan.k === k);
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
): Promise<'marked' | 'skipped' | StoreFailureKind> {
  if (!DAY_SHAPE.test(day)) return 'skipped';
  try {
    const { meta } = await store.readState();
    if (meta === null || meta.uid !== sessionUid) return 'skipped';
    const { k } = await deriveDoorKeys(normalizeManualBookingRef(rawScan), meta.salt, meta.iterations);
    await store.markAdmitted(k, day);
    return 'marked';
  } catch (error) {
    return error instanceof StoreError ? error.kind : 'failed';
  }
}
