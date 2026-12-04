// One offline scan on the phone (spec B2, B9, B10). The raw scan (a booking reference) lives in
// memory only: it derives the key and the proof, and is never stored, queued or logged.
// "Admitted" is returned only after the queue transaction completed; a failed write is a visible
// `storage-failed`, never an admission.
import { normalizeManualBookingRef } from '../booking-ref-normalize';
import { decideOffline, type OfflineDecision } from './decide';
import { deriveDoorKeys, doorScanProof } from './door-key';
import { withAdmission } from './entry-merge';
import {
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
}

function toDate(iso: string): Date {
  return new Date(iso);
}

function decisionInput(meta: StoredListMeta, entry: Parameters<typeof decideOffline>[0]['entry'], nowMs: number) {
  return {
    entry,
    now: new Date(nowMs + meta.clockOffsetMs),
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

export async function scanOffline(input: OfflineScanInput): Promise<OfflineScanResult> {
  const { store, rawScan, eventId, phoneNowMs, sessionUid } = input;
  try {
    const meta = await store.readMeta();
    if (!listUsable(meta, sessionUid)) return { kind: 'cannot-decide' };
    const { k, scanKey } = await deriveDoorKeys(normalizeManualBookingRef(rawScan), meta.salt, meta.iterations);
    const entry = await store.getEntry(k);
    const decision = decideOffline(decisionInput(meta, entry, phoneNowMs));
    if (!decision.ok && decision.code === 'undecidable-offline') return { kind: 'cannot-decide' };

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
    if (decision.ok && entry !== null) {
      await store.recordScan(scan, withAdmission(entry, decision.day));
      return { kind: 'admitted', day: decision.day, ticketType: entry.t, firstAdmission: decision.firstAdmission };
    }
    if (decision.ok) return { kind: 'cannot-decide' };
    await recordRefusal(store, scan);
    return { kind: 'refused', code: decision.code };
  } catch (error) {
    return storageFailure(error);
  }
}

/** A refusal is audit data: the answer on screen never depends on it being stored. */
async function recordRefusal(store: DoorLocalStore, scan: QueuedScan): Promise<void> {
  try {
    await store.recordScan(scan, null);
  } catch {
    // Best effort by design (spec B10): the refusal is still shown; only its audit row is lost.
  }
}
