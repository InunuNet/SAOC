// Pure rule shared by every store: `mergeEntry` puts this phone's admitted days on a list entry at
// decision time (the list itself is never written by a scan). The decision transaction itself is
// `planDecision` in scan-plan.ts.
import type { OfflineEntry } from './decide';

/** The entry with `markedDays` merged in: a mark always counts as checked in, unless void. */
export function mergeEntry(incoming: OfflineEntry, markedDays: string[] | undefined): OfflineEntry {
  if (markedDays === undefined || markedDays.length === 0 || incoming.s === 'void') return incoming;
  const days = Array.from(new Set([...incoming.c, ...markedDays])).sort();
  return { ...incoming, s: 'checked-in', c: days };
}
