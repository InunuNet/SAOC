// In-memory DoorLocalStore for unit tests: the repo has no fake IndexedDB, so the store logic is
// tested against this implementation of the same interface (the IndexedDB backend itself is
// covered by the headless browser runs). `failWrites` makes every write reject like a full disk,
// leaving the state untouched, which is what an aborted transaction does.
import type { OfflineEntry } from './decide';
import { markedEntry, mergeEntry, pendingAdmissionDays, planRecord } from './entry-merge';
import {
  StoreError,
  type DoorLocalStore,
  type QueuedScan,
  type RecordGuard,
  type RecordOutcome,
  type StoredListMeta,
  type StoreFailureKind,
} from './store';

export class MemoryDoorStore implements DoorLocalStore {
  meta: StoredListMeta | null = null;
  entries = new Map<string, OfflineEntry>();
  queue = new Map<string, QueuedScan>();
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
      deviceId: this.deviceId,
    });
  }

  async readMeta(): Promise<StoredListMeta | null> {
    return this.meta === null || this.signedOut ? null : structuredClone(this.meta);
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
    if (this.signedOut) return;
    const pending = pendingAdmissionDays([...this.queue.values()]);
    if (full) this.entries.clear();
    for (const entry of entries) this.entries.set(entry.k, mergeEntry(structuredClone(entry), pending.get(entry.k)));
    this.meta = structuredClone(meta);
  }

  async recordScan(scan: QueuedScan, decided: OfflineEntry | null, guard?: RecordGuard): Promise<RecordOutcome> {
    this.guardWrite();
    const current = decided === null ? null : (this.entries.get(decided.k) ?? null);
    const plan = planRecord({ scan, current, meta: this.meta, signedOut: this.signedOut, guard });
    if (plan.outcome !== 'recorded') return plan.outcome;
    this.queue.set(scan.eventId, structuredClone(scan));
    if (plan.entry !== null) this.entries.set(plan.entry.k, structuredClone(plan.entry));
    if (plan.meta !== null) this.meta = structuredClone(plan.meta);
    return 'recorded';
  }

  async markAdmitted(k: string, day: string): Promise<void> {
    this.guardWrite();
    const next = markedEntry(this.entries.get(k) ?? null, day);
    if (next !== null) this.entries.set(k, structuredClone(next));
  }

  async raiseHighWater(ms: number): Promise<void> {
    this.guardWrite();
    if (this.meta !== null) this.meta = { ...this.meta, highWaterMs: Math.max(this.meta.highWaterMs ?? 0, ms) };
  }

  async setSignedOut(signedOut: boolean): Promise<void> {
    this.signedOut = signedOut;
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
