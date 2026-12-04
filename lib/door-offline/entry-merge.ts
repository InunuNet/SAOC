// Pure rule shared by every store: an incoming list entry must not forget an admission this phone
// made and has not uploaded yet. Without it a delta that was cut before the server applied the
// queued scan would overwrite the local admission and the ticket could be used a second time.
import type { OfflineEntry } from './decide';
import type { QueuedScan } from './store';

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
