// In-memory DoorLocalStore for unit tests: the repo has no fake IndexedDB, so the store logic is
// tested against this implementation of the same interface (the IndexedDB backend itself is
// covered by the headless browser runs). `failWrites` makes every write reject like a full disk,
// leaving the state untouched, which is what an aborted transaction does.
import type { OfflineEntry } from './decide';
import {
  StoreError,
  markId,
  markIsExpired,
  offDayAfterApply,
  paramsOf,
  type ApplyListInput,
  type DecisionPlan,
  type DecisionSnapshot,
  type DoorLocalStore,
  type DoorMark,
  type LastParams,
  type OfflineScanResult,
  type PreparedScan,
  type QueuedScan,
  type StoredListMeta,
  type StoredState,
  type StoreFailureKind,
} from './store';

export class MemoryDoorStore implements DoorLocalStore {
  meta: StoredListMeta | null = null;
  entries = new Map<string, OfflineEntry>();
  queue = new Map<string, QueuedScan>();
  marks = new Map<string, DoorMark>();
  lastParams: LastParams | null = null;
  offlineOffDay: string | null = null;
  deviceId: string | null = null;
  failWrites: StoreFailureKind | null = null;
  signedOut = false;

  private guardWrite(): void {
    if (this.failWrites !== null) throw new StoreError(this.failWrites);
  }

  /** Everything this store holds, as one string: tests scan it for personal data. */
  dump(): string {
    return JSON.stringify({
      meta: this.meta,
      entries: [...this.entries.values()],
      queue: [...this.queue.values()],
      marks: [...this.marks.values()],
      lastParams: this.lastParams,
      offlineOffDay: this.offlineOffDay,
      deviceId: this.deviceId,
    });
  }

  /** Test-only: put a decided scan straight into the queue. */
  enqueue(scan: QueuedScan): void {
    this.queue.set(scan.eventId, structuredClone(scan));
  }

  async readState(): Promise<StoredState> {
    return {
      meta: this.meta === null || this.signedOut ? null : structuredClone(this.meta),
      signedOut: this.signedOut,
      offlineOffDay: this.offlineOffDay,
    };
  }

  async applyList(input: ApplyListInput): Promise<'applied' | 'signed-out'> {
    const { meta, entries, full, signedOutAtStart } = input;
    this.guardWrite();
    if (this.signedOut && !signedOutAtStart) return 'signed-out';
    this.signedOut = false;
    const offDay = offDayAfterApply(this.lastParams, meta, full);
    if (offDay !== null) this.offlineOffDay = offDay;
    this.lastParams = { params: paramsOf(meta), day: meta.listDay };
    if (full) {
      this.entries.clear();
      for (const [id, mark] of this.marks) if (markIsExpired(mark.day, meta.listDay)) this.marks.delete(id);
    }
    if (!full) for (const [k, stored] of this.entries) if (stored.z === true) this.entries.delete(k);
    for (const entry of entries) this.entries.set(entry.k, structuredClone(entry));
    this.meta = structuredClone(meta);
    return 'applied';
  }

  async recordDecision(
    prepared: PreparedScan,
    plan: (snapshot: DecisionSnapshot) => DecisionPlan
  ): Promise<OfflineScanResult> {
    const stored = this.entries.get(prepared.k);
    const decided = plan({
      meta: this.meta === null ? null : structuredClone(this.meta),
      signedOut: this.signedOut,
      offlineOffDay: this.offlineOffDay,
      entry: stored === undefined ? null : structuredClone(stored),
      markedDays: [...this.marks.values()].filter((mark) => mark.k === prepared.k).map((mark) => mark.day).sort(),
    });
    const { write } = decided;
    if (write === null) return decided.result;
    this.guardWrite(); // a failed transaction writes nothing, so the check comes before every write
    this.queue.set(write.scan.eventId, structuredClone(write.scan));
    if (write.mark !== null) this.marks.set(markId(write.mark.k, write.mark.day), { id: markId(write.mark.k, write.mark.day), ...write.mark });
    if (write.lastSeenMs !== null && this.meta !== null) this.meta = { ...this.meta, lastSeenMs: write.lastSeenMs };
    return decided.result;
  }

  async markAdmitted(k: string, day: string): Promise<void> {
    this.guardWrite();
    this.marks.set(markId(k, day), { id: markId(k, day), k, day });
  }

  async setOfflineOffDay(day: string): Promise<void> {
    this.guardWrite();
    if (this.offlineOffDay === null || this.offlineOffDay < day) this.offlineOffDay = day;
  }

  async setSignedOut(): Promise<void> {
    this.signedOut = true;
  }

  async queuedScans(limit: number): Promise<QueuedScan[]> {
    return [...this.queue.values()]
      .sort((a, b) => (a.deviceScannedAt === b.deviceScannedAt ? 0 : a.deviceScannedAt < b.deviceScannedAt ? -1 : 1))
      .slice(0, limit)
      .map((scan) => structuredClone(scan));
  }

  async queueSize(): Promise<number> {
    return this.queue.size;
  }

  async removeScans(eventIds: string[]): Promise<void> {
    this.guardWrite();
    for (const id of eventIds) this.queue.delete(id);
  }

  async wipeList(): Promise<void> {
    this.guardWrite();
    this.entries.clear();
    this.meta = null;
  }

  async readDeviceId(): Promise<string | null> {
    return this.deviceId;
  }

  async writeDeviceId(deviceId: string): Promise<void> {
    this.guardWrite();
    this.deviceId = deviceId;
  }
}
