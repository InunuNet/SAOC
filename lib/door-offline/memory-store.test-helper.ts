// In-memory DoorLocalStore for unit tests: the repo has no fake IndexedDB, so the store logic is
// tested against this implementation of the same interface (the IndexedDB backend itself is
// covered by the headless browser runs). `failWrites` makes every write reject like a full disk,
// leaving the state untouched, which is what an aborted transaction does.
import type { OfflineEntry } from './decide';
import { planDecision } from './entry-merge';
import {
  StoreError,
  markId,
  markIsExpired,
  offDayAfterApply,
  paramsOf,
  type ApplyListOptions,
  type DecisionOutcome,
  type DecisionRequest,
  type DecisionState,
  type DoorLocalStore,
  type DoorMark,
  type LastParams,
  type PullStart,
  type QueuedScan,
  type StoredListMeta,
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

  async readMeta(): Promise<StoredListMeta | null> {
    return this.meta === null || this.signedOut ? null : structuredClone(this.meta);
  }

  async readPullStart(): Promise<PullStart> {
    return { meta: await this.readMeta(), signedOut: this.signedOut };
  }

  async readDecisionState(): Promise<DecisionState> {
    return { meta: await this.readMeta(), offlineOffDay: this.offlineOffDay };
  }

  async applyList(meta: StoredListMeta, entries: OfflineEntry[], full: boolean, options: ApplyListOptions): Promise<void> {
    this.guardWrite();
    if (this.signedOut && !options.signedOutAtStart) return;
    this.signedOut = false;
    const offDay = offDayAfterApply(this.lastParams, meta, full);
    if (offDay !== null) this.offlineOffDay = offDay;
    this.lastParams = { params: paramsOf(meta), day: meta.listDay };
    if (full) {
      this.entries.clear();
      for (const [id, mark] of this.marks) if (markIsExpired(mark.day, meta.listDay)) this.marks.delete(id);
    }
    for (const entry of entries) this.entries.set(entry.k, structuredClone(entry));
    this.meta = structuredClone(meta);
  }

  async runDecision(request: DecisionRequest): Promise<DecisionOutcome> {
    this.guardWrite();
    const stored = this.entries.get(request.k);
    const plan = planDecision(request, {
      meta: this.meta === null ? null : structuredClone(this.meta),
      signedOut: this.signedOut,
      offlineOffDay: this.offlineOffDay,
      entry: stored === undefined ? null : structuredClone(stored),
      markedDays: [...this.marks.values()].filter((mark) => mark.k === request.k).map((mark) => mark.day).sort(),
    });
    if (plan.kind === 'cannot-decide') return { kind: 'cannot-decide' };
    this.queue.set(plan.row.eventId, structuredClone(plan.row));
    if (plan.mark !== null) this.marks.set(markId(plan.mark.k, plan.mark.day), { id: markId(plan.mark.k, plan.mark.day), ...plan.mark });
    if (plan.meta !== null) this.meta = structuredClone(plan.meta);
    return { kind: 'decided', decision: plan.decision, entry: plan.entry };
  }

  async markAdmitted(k: string, day: string): Promise<void> {
    this.guardWrite();
    this.marks.set(markId(k, day), { id: markId(k, day), k, day });
  }

  async setOfflineOffDay(day: string): Promise<void> {
    this.guardWrite();
    if (this.offlineOffDay === null || this.offlineOffDay < day) this.offlineOffDay = day;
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

  async queuedAdmitKeys(day: string): Promise<string[]> {
    return [...this.queue.values()].filter((scan) => scan.outcome === 'admit' && scan.day === day).map((scan) => scan.k);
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
