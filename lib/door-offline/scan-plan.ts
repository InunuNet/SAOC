// The whole of the decision transaction (O7 to O10) as one pure, synchronous function over what the
// store read INSIDE its transaction. The store only reads the snapshot and writes the plan, so the
// check and the write cannot be split by another scan, another tab or a sync.
import { decideOffline, type OfflineDecision, type OfflineEntry } from './decide';
import { mergeEntry } from './entry-merge';
import {
  listVersion,
  type DecisionPlan,
  type DecisionSnapshot,
  type PreparedScan,
  type QueuedScan,
  type StoredListMeta,
} from './store';

const CANNOT: DecisionPlan = { result: { kind: 'cannot-decide' }, write: null };

function toDate(iso: string): Date {
  return new Date(iso);
}

/** effectiveNow of R2: the phone clock plus the last measured distance to the server. */
export function effectiveNowMs(meta: StoredListMeta, phoneNowMs: number): number {
  return phoneNowMs + meta.clockOffsetMs;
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
    liveMode: meta.liveMode,
  };
}

/** O7: may this phone still decide on the list the header checks (O2 to O6) were made on? */
function mayDecide(
  snapshot: DecisionSnapshot,
  prepared: PreparedScan
): snapshot is DecisionSnapshot & { meta: StoredListMeta } {
  const { meta, signedOut, offlineOffDay } = snapshot;
  if (signedOut || meta === null) return false;
  if (listVersion(meta) !== prepared.version || meta.uid !== prepared.sessionUid) return false;
  return offlineOffDay === null || offlineOffDay < meta.listDay;
}

function queueRow(meta: StoredListMeta, prepared: PreparedScan, outcome: string, day: string | null): QueuedScan {
  return {
    eventId: prepared.eventId,
    k: prepared.k,
    outcome,
    day,
    deviceScannedAt: new Date(prepared.phoneNowMs).toISOString(),
    clockOffsetMs: meta.clockOffsetMs,
    scannedByUid: prepared.sessionUid,
    listStamp: meta.listStamp,
    scanProof: prepared.scanProof,
  };
}

function resultOf(decision: OfflineDecision, entry: OfflineEntry | null): DecisionPlan['result'] {
  if (decision.ok) {
    return {
      kind: 'admitted',
      day: decision.day,
      ticketType: entry === null ? '' : entry.t,
      firstAdmission: decision.firstAdmission,
      // F3: an admitted door-test entry keeps its mark so the banner can show it.
      ...(entry !== null && entry.z === true ? { test: true as const } : {}),
    };
  }
  if (decision.code === 'undecidable-offline') return { kind: 'cannot-decide' };
  return { kind: 'refused', code: decision.code };
}

/**
 * O7 to O10. Never a second pass: anything unexpected is `cannot-decide` with nothing written.
 * A refusal writes its queue row; an admission also writes the mark (k, day) and
 * `lastSeenMs = max(lastSeenMs, effectiveNow)`.
 */
export function planDecision(snapshot: DecisionSnapshot, prepared: PreparedScan): DecisionPlan {
  if (!mayDecide(snapshot, prepared)) return CANNOT; // O7
  const { meta } = snapshot;
  const effectiveMs = effectiveNowMs(meta, prepared.phoneNowMs);
  const entry = snapshot.entry === null ? null : mergeEntry(snapshot.entry, snapshot.markedDays);
  const decision = decideOffline(decisionInput(meta, entry, effectiveMs));
  if (!decision.ok && decision.code === 'undecidable-offline') return CANNOT; // O8
  if (!decision.ok) {
    return { result: resultOf(decision, entry), write: { scan: queueRow(meta, prepared, decision.code, null), mark: null, lastSeenMs: null } }; // O9
  }
  // O10: an offline admission always carries the list's own day (R5); anything else cannot be trusted.
  if (decision.day !== meta.listDay || entry === null) return CANNOT;
  return {
    result: resultOf(decision, entry),
    write: {
      scan: queueRow(meta, prepared, 'admit', decision.day),
      mark: { k: prepared.k, day: decision.day },
      lastSeenMs: Math.max(meta.lastSeenMs, effectiveMs),
    },
  };
}
