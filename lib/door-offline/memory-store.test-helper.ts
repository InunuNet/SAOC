// In-memory DoorLocalStore for unit tests: the repo has no fake IndexedDB, so the store logic is
// tested against this implementation of the same interface (the IndexedDB backend itself is
// covered by the headless browser runs). `failWrites` makes every write reject like a full disk,
// leaving the state untouched, which is what an aborted transaction does.
import type { OfflineEntry } from './decide';
import { entryAfterAdmission, mergeEntry, pendingAdmissionDays } from './entry-merge';
import {
  StoreError,
  type DoorLocalStore,
  type QueuedScan,
  type StoredListMeta,
  type StoreFailureKind,
} from './store';

export class MemoryDoorStore implements DoorLocalStore {
  meta: StoredListMeta | null = null;
  entries = new Map<string, OfflineEntry>();
  queue = new Map<string, QueuedScan>();
  deviceId: string | null = null;
  failWrites: StoreFailureKind | null = null;

  private guardWrite(): void {
    if (this.failWrites !== null) throw new StoreError(this.failWrites);
  }

  /** Everything this store holds, as one string: tests scan it for personal data. */
  dump(): string {
    return JSON.stringify({
      meta: this.meta,
      entries: [...this.entries.values()],
      queue: [...this.queue.values()],
      deviceId: this.deviceId,
    });
  }

  async readMeta(): Promise<StoredListMeta | null> {
    return this.meta === null ? null : structuredClone(this.meta);
  }

  async writeMeta(meta: StoredListMeta): Promise<void> {
    this.guardWrite();
    this.meta = structuredClone(meta);
  }

  async getEntry(k: string): Promise<OfflineEntry | null> {
    const found = this.entries.get(k);
    return found === undefined ? null : structuredClone(found);
  }

  async applyList(meta: StoredListMeta, entries: OfflineEntry[], full: boolean): Promise<void> {
    this.guardWrite();
    const pending = pendingAdmissionDays([...this.queue.values()]);
    if (full) this.entries.clear();
    for (const entry of entries) this.entries.set(entry.k, mergeEntry(structuredClone(entry), pending.get(entry.k)));
    this.meta = structuredClone(meta);
  }

  async recordScan(scan: QueuedScan, decided: OfflineEntry | null): Promise<void> {
    this.guardWrite();
    this.queue.set(scan.eventId, structuredClone(scan));
    if (decided === null) return;
    const next = entryAfterAdmission(this.entries.get(decided.k) ?? null, scan);
    if (next !== null) this.entries.set(next.k, structuredClone(next));
  }

  async queuedScans(limit: number): Promise<QueuedScan[]> {
    return [...this.queue.values()]
      .sort((a, b) => (a.deviceScannedAt === b.deviceScannedAt ? (a.eventId < b.eventId ? -1 : 1) : a.deviceScannedAt < b.deviceScannedAt ? -1 : 1))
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
