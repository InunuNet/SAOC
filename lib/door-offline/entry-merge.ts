// Pure rules shared by every store. `mergeEntry` puts this phone's admitted days on a list entry at
// decision time (the list itself is never written by a scan). `planDecision` is the whole of the
// decision transaction (O7 to O10) over what the store just read INSIDE its transaction.
import type { OfflineDecision, OfflineEntry } from './decide';
import type { DecisionRequest, QueuedScan, StoredListMeta } from './store';
import { listVersion } from './store';

/** The entry with `markedDays` merged in: a mark always counts as checked in, unless void. */
export function mergeEntry(incoming: OfflineEntry, markedDays: string[] | undefined): OfflineEntry {
  if (markedDays === undefined || markedDays.length === 0 || incoming.s === 'void') return incoming;
  const days = Array.from(new Set([...incoming.c, ...markedDays])).sort();
  return { ...incoming, s: 'checked-in', c: days };
}

/** What the transaction read: the header, the signed-out marker, `offlineOffDay`, the entry and its marks. */
export interface DecisionSnapshot {
  meta: StoredListMeta | null;
  signedOut: boolean;
  offlineOffDay: string | null;
  entry: OfflineEntry | null;
  markedDays: string[];
}

export type DecisionPlan =
  | { kind: 'cannot-decide' }
  | {
      kind: 'decided';
      decision: OfflineDecision;
      /** The entry the decision was made on (marks merged), for the answer only: never written. */
      entry: OfflineEntry | null;
      /** The queue row to write. */
      row: QueuedScan;
      /** The admission mark to write (admission only). */
      mark: { k: string; day: string } | null;
      /** The header to write back with `lastSeenMs` raised (admission only). */
      meta: StoredListMeta | null;
    };

const CANNOT: DecisionPlan = { kind: 'cannot-decide' };

/** O7: may this phone still decide on the list the checks were made on? */
function mayDecide(request: DecisionRequest, snapshot: DecisionSnapshot): snapshot is DecisionSnapshot & { meta: StoredListMeta } {
  const { meta, signedOut, offlineOffDay } = snapshot;
  if (signedOut || meta === null) return false;
  if (listVersion(meta) !== request.version || meta.uid !== request.sessionUid) return false;
  return offlineOffDay === null || offlineOffDay < meta.listDay;
}

/** O7 to O10, pure. Never a second pass: anything unexpected is `cannot-decide` with nothing written. */
export function planDecision(request: DecisionRequest, snapshot: DecisionSnapshot): DecisionPlan {
  if (!mayDecide(request, snapshot)) return CANNOT;
  const { meta } = snapshot;
  const entry = snapshot.entry === null ? null : mergeEntry(snapshot.entry, snapshot.markedDays);
  const decision = request.decide(entry, meta);
  if (!decision.ok && decision.code === 'undecidable-offline') return CANNOT; // O8
  if (!decision.ok) {
    return { kind: 'decided', decision, entry, row: { ...request.scan, outcome: decision.code, day: null }, mark: null, meta: null }; // O9
  }
  // O10: an offline admission always carries the list's own day (R5); anything else cannot be trusted.
  if (decision.day !== meta.listDay || entry === null) return CANNOT;
  return {
    kind: 'decided',
    decision,
    entry,
    row: { ...request.scan, outcome: 'admit', day: decision.day },
    mark: { k: entry.k, day: decision.day },
    meta: { ...meta, lastSeenMs: Math.max(meta.lastSeenMs, request.effectiveMs) },
  };
}
