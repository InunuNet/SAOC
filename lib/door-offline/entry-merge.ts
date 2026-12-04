// Pure rule shared by every store: an incoming list entry must not forget an admission this phone
// made and has not uploaded yet. Without it a delta that was cut before the server applied the
// queued scan would overwrite the local admission and the ticket could be used a second time.
import type { OfflineEntry } from './decide';
import {
  listVersion,
  type QueuedScan,
  type RecordGuard,
  type RecordOutcome,
  type StoredListMeta,
} from './store';

/** Days this phone admitted per key whose scan is still waiting for the server. */
export function pendingAdmissionDays(queue: QueuedScan[]): Map<string, string[]> {
  const days = new Map<string, string[]>();
  for (const scan of queue) {
    if (scan.outcome !== 'admit' || scan.day === null) continue;
    days.set(scan.k, [...(days.get(scan.k) ?? []), scan.day]);
  }
  return days;
}

export function mergeEntry(incoming: OfflineEntry, pendingDays: string[] | undefined): OfflineEntry {
  if (pendingDays === undefined || pendingDays.length === 0 || incoming.s === 'void') return incoming;
  const days = Array.from(new Set([...incoming.c, ...pendingDays])).sort();
  return { ...incoming, s: 'checked-in', c: days };
}

/** The entry after this phone admitted `day` on it. */
export function withAdmission(entry: OfflineEntry, day: string): OfflineEntry {
  return { ...entry, s: 'checked-in', c: Array.from(new Set([...entry.c, day])).sort() };
}

/** The entry after a server-recorded admission: null when there is nothing to mark. */
export function markedEntry(current: OfflineEntry | null, day: string): OfflineEntry | null {
  if (current === null || current.s === 'void') return null;
  return withAdmission(current, day);
}

export interface RecordPlan {
  outcome: RecordOutcome;
  /** The entry to write (only when `recorded` and the scan admits). */
  entry: OfflineEntry | null;
  /** The header to write back with a raised high-water mark (only when `recorded`). */
  meta: StoredListMeta | null;
}

/**
 * The decision of recordScan, shared by every store, over what the store just read INSIDE its
 * transaction. Pure: the store does the reads and, for `recorded`, the writes.
 */
export function planRecord(input: {
  scan: QueuedScan;
  current: OfflineEntry | null;
  meta: StoredListMeta | null;
  signedOut: boolean;
  guard: RecordGuard | undefined;
}): RecordPlan {
  const { scan, current, meta, signedOut, guard } = input;
  const none = { entry: null, meta: null };
  if (guard !== undefined && (meta === null || signedOut || listVersion(meta) !== guard.version)) {
    return { outcome: 'stale', ...none };
  }
  let entry: OfflineEntry | null = null;
  if (scan.outcome === 'admit' && scan.day !== null) {
    const usable = current !== null && current.s !== 'void';
    // Without a guard the caller only queues (no decision to protect): nothing to mark or refuse.
    if (!usable && guard !== undefined) return { outcome: 'stale', ...none };
    if (usable && current.c.includes(scan.day)) return { outcome: 'already-admitted', ...none };
    entry = usable ? withAdmission(current, scan.day) : null;
  }
  const raised =
    guard !== undefined && meta !== null
      ? { ...meta, highWaterMs: Math.max(meta.highWaterMs ?? 0, guard.effectiveMs) }
      : null;
  return { outcome: 'recorded', entry, meta: raised };
}
