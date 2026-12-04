// IndexedDB backend of DoorLocalStore: the platform API directly, no library (spec B10: about 150
// bytes an entry, so 5,000 tickets stay under 1 MB). Every write resolves only when its transaction
// has COMPLETED, so "durably written" means the browser confirmed it. Failures become StoreError
// (quota, unavailable, failed) and never carry scan data.
import type { OfflineEntry } from './decide';
import { markedEntry, mergeEntry, pendingAdmissionDays, planRecord } from './entry-merge';
import { isEntry, isMark, isStoredMeta } from './stored-validate';
import {
  markId,
  nextRetired,
  StoreError,
  type ApplyListOptions,
  type DoorLocalStore,
  type DoorMark,
  type QueuedScan,
  type RecordGuard,
  type RecordOutcome,
  type RetiredParams,
  type StoredListMeta,
  type StoreFailureKind,
} from './store';

const DB_NAME = 'saoc-door-offline';
const DB_VERSION = 2;
const META_STORE = 'meta';
const ENTRY_STORE = 'entries';
const QUEUE_STORE = 'queue';
const MARK_STORE = 'marks';
const LIST_META_KEY = 'list';
const DEVICE_KEY = 'device';
const SIGNED_OUT_KEY = 'signedOut';
const RETIRED_KEY = 'retired';

function failureKind(error: unknown): StoreFailureKind {
  const name = error instanceof DOMException || error instanceof Error ? error.name : '';
  if (name === 'QuotaExceededError') return 'quota';
  if (name === 'InvalidStateError' || name === 'SecurityError' || name === 'NotFoundError') {
    return 'unavailable';
  }
  return 'failed';
}

function toStoreError(error: unknown): StoreError {
  return error instanceof StoreError ? error : new StoreError(failureKind(error), error);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Resolves on `complete`; an abort (quota, eviction mid-write) rejects with the abort reason. */
function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException('aborted', 'AbortError'));
  });
}

/** Every mark of one key, read inside `tx`. */
async function marksOf(tx: IDBTransaction, k: string): Promise<string[]> {
  const range = IDBKeyRange.bound(`${k}|`, `${k}|\uffff`);
  const found: unknown[] = await request(tx.objectStore(MARK_STORE).getAll(range));
  return found.filter(isMark).map((mark) => mark.day).sort();
}

function isRetired(value: unknown): value is RetiredParams {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>; // untrusted stored bytes, each field checked here
  return typeof item.salt === 'string' && typeof item.iterations === 'number' && typeof item.day === 'string';
}

async function readRetired(tx: IDBTransaction): Promise<RetiredParams[]> {
  const found: unknown = await request(tx.objectStore(META_STORE).get(RETIRED_KEY));
  return Array.isArray(found) ? found.filter(isRetired) : [];
}

/**
 * Marks of earlier days go. A salt or iterations change does NOT drop marks: the old parameters are
 * kept as retired until the end of that list's day, so the old keys still resolve (ruling 1).
 */
async function pruneMarks(tx: IDBTransaction, meta: StoredListMeta, prior: unknown): Promise<void> {
  const markStore = tx.objectStore(MARK_STORE);
  const retired = nextRetired(await readRetired(tx), isStoredMeta(prior) ? prior : null, meta);
  tx.objectStore(META_STORE).put(retired, RETIRED_KEY);
  const all: unknown[] = await request(markStore.getAll());
  for (const mark of all) if (isMark(mark) && mark.day < meta.listDay) markStore.delete(mark.id);
}

function openDatabase(factory: IDBFactory, onClosed: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = factory.open(DB_NAME, DB_VERSION);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      const missing = (name: string): boolean => !db.objectStoreNames.contains(name);
      if (missing(META_STORE)) db.createObjectStore(META_STORE);
      if (missing(ENTRY_STORE)) db.createObjectStore(ENTRY_STORE, { keyPath: 'k' });
      if (missing(QUEUE_STORE)) db.createObjectStore(QUEUE_STORE, { keyPath: 'eventId' });
      if (missing(MARK_STORE)) db.createObjectStore(MARK_STORE, { keyPath: 'id' });
    };
    opening.onsuccess = () => {
      const db = opening.result;
      // A sign-out that deletes the database must never wait on this page's open connection.
      db.onversionchange = () => {
        db.close();
        onClosed(); // the next use opens a fresh connection (it fails cleanly while the db is gone)
      };
      resolve(db);
    };
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => reject(new DOMException('blocked', 'InvalidStateError'));
  });
}

function mark(k: string, day: string): DoorMark {
  return { id: markId(k, day), k, day };
}

function byScanTime(a: QueuedScan, b: QueuedScan): number {
  if (a.deviceScannedAt !== b.deviceScannedAt) return a.deviceScannedAt < b.deviceScannedAt ? -1 : 1;
  return a.eventId < b.eventId ? -1 : 1;
}

class IndexedDbDoorStore implements DoorLocalStore {
  private opening: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory: IDBFactory) {}

  private database(): Promise<IDBDatabase> {
    this.opening ??= openDatabase(this.factory, () => {
      this.opening = null;
    }).catch((error: unknown) => {
      this.opening = null;
      throw toStoreError(error);
    });
    return this.opening;
  }

  private async run<T>(
    stores: string[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => Promise<T>
  ): Promise<T> {
    try {
      const db = await this.database();
      const tx = db.transaction(stores, mode);
      const done = transactionDone(tx);
      let value: T;
      try {
        value = await work(tx);
      } catch (error) {
        done.catch(() => undefined); // the abort below rejects `done`; the caller gets `error`
        try {
          tx.abort();
        } catch {
          // already finished or aborted: nothing left to roll back
        }
        throw error;
      }
      await done;
      return value;
    } catch (error) {
      throw toStoreError(error);
    }
  }

  readMeta(): Promise<StoredListMeta | null> {
    return this.run([META_STORE], 'readonly', async (tx) => {
      const store = tx.objectStore(META_STORE);
      const [found, signedOut]: [unknown, unknown] = await Promise.all([
        request(store.get(LIST_META_KEY)),
        request(store.get(SIGNED_OUT_KEY)),
      ]);
      // Boundary: stored bytes are untrusted after eviction or a version change.
      return signedOut !== true && isStoredMeta(found) ? found : null;
    });
  }

  writeMeta(meta: StoredListMeta): Promise<void> {
    return this.run([META_STORE], 'readwrite', async (tx) => {
      tx.objectStore(META_STORE).put(meta, LIST_META_KEY);
    });
  }

  getEntry(k: string): Promise<OfflineEntry | null> {
    return this.run([ENTRY_STORE, MARK_STORE], 'readonly', async (tx) => {
      const found: unknown = await request(tx.objectStore(ENTRY_STORE).get(k));
      return isEntry(found) ? mergeEntry(found, await marksOf(tx, k)) : null;
    });
  }

  markedDays(k: string): Promise<string[]> {
    return this.run([MARK_STORE], 'readonly', (tx) => marksOf(tx, k));
  }

  applyList(meta: StoredListMeta, entries: OfflineEntry[], full: boolean, options?: ApplyListOptions): Promise<void> {
    return this.run([META_STORE, ENTRY_STORE, QUEUE_STORE, MARK_STORE], 'readwrite', async (tx) => {
      const signedOut: unknown = await request(tx.objectStore(META_STORE).get(SIGNED_OUT_KEY));
      if (signedOut === true && options?.clearSignedOut !== true) return; // signed out: write nothing
      tx.objectStore(META_STORE).delete(SIGNED_OUT_KEY);
      await pruneMarks(tx, meta, await request(tx.objectStore(META_STORE).get(LIST_META_KEY)));
      const queue = (await request(tx.objectStore(QUEUE_STORE).getAll())) as QueuedScan[]; // our own store, shape written by recordScan
      const pending = pendingAdmissionDays(queue);
      const entryStore = tx.objectStore(ENTRY_STORE);
      if (full) entryStore.clear();
      for (const entry of entries) entryStore.put(mergeEntry(entry, pending.get(entry.k)));
      tx.objectStore(META_STORE).put(meta, LIST_META_KEY);
    });
  }

  recordScan(scan: QueuedScan, decided: OfflineEntry | null, guard?: RecordGuard): Promise<RecordOutcome> {
    return this.run([META_STORE, ENTRY_STORE, QUEUE_STORE, MARK_STORE], 'readwrite', async (tx) => {
      // Everything is read INSIDE this transaction: the check and the write cannot be split by
      // another scan, another tab or a sync (IndexedDB serialises overlapping readwrite scopes).
      const metaStore = tx.objectStore(META_STORE);
      const [rawMeta, signedOut]: [unknown, unknown] = await Promise.all([
        request(metaStore.get(LIST_META_KEY)),
        request(metaStore.get(SIGNED_OUT_KEY)),
      ]);
      const rawEntry: unknown = decided === null ? null : await request(tx.objectStore(ENTRY_STORE).get(decided.k));
      const marked = decided === null ? [] : await marksOf(tx, decided.k);
      const plan = planRecord({
        scan,
        current: isEntry(rawEntry) ? mergeEntry(rawEntry, marked) : null,
        meta: isStoredMeta(rawMeta) ? rawMeta : null,
        signedOut: signedOut === true,
        guard,
      });
      if (plan.outcome !== 'recorded') return plan.outcome;
      tx.objectStore(QUEUE_STORE).put(scan);
      if (plan.entry !== null) {
        tx.objectStore(ENTRY_STORE).put(plan.entry);
        if (scan.day !== null) tx.objectStore(MARK_STORE).put(mark(plan.entry.k, scan.day));
      }
      if (plan.meta !== null) metaStore.put(plan.meta, LIST_META_KEY);
      return plan.outcome;
    });
  }

  markAdmitted(k: string, day: string): Promise<void> {
    return this.run([ENTRY_STORE, MARK_STORE], 'readwrite', async (tx) => {
      tx.objectStore(MARK_STORE).put(mark(k, day));
      const found: unknown = await request(tx.objectStore(ENTRY_STORE).get(k));
      const next = markedEntry(isEntry(found) ? found : null, day);
      if (next !== null) tx.objectStore(ENTRY_STORE).put(next);
    });
  }

  retiredParams(): Promise<RetiredParams[]> {
    return this.run([META_STORE], 'readonly', (tx) => readRetired(tx));
  }

  raiseHighWater(ms: number): Promise<void> {
    return this.run([META_STORE], 'readwrite', async (tx) => {
      const metaStore = tx.objectStore(META_STORE);
      const found: unknown = await request(metaStore.get(LIST_META_KEY));
      if (!isStoredMeta(found)) return;
      metaStore.put({ ...found, highWaterMs: Math.max(found.highWaterMs ?? 0, ms) }, LIST_META_KEY);
    });
  }

  setSignedOut(signedOut: boolean): Promise<void> {
    return this.run([META_STORE], 'readwrite', async (tx) => {
      const metaStore = tx.objectStore(META_STORE);
      if (signedOut) metaStore.put(true, SIGNED_OUT_KEY);
      else metaStore.delete(SIGNED_OUT_KEY);
    });
  }

  queuedScans(limit: number): Promise<QueuedScan[]> {
    return this.run([QUEUE_STORE], 'readonly', async (tx) => {
      const all = (await request(tx.objectStore(QUEUE_STORE).getAll())) as QueuedScan[]; // our own store, shape written by recordScan
      return all.sort(byScanTime).slice(0, limit);
    });
  }

  queueSize(): Promise<number> {
    return this.run([QUEUE_STORE], 'readonly', (tx) => request(tx.objectStore(QUEUE_STORE).count()));
  }

  removeScans(eventIds: string[]): Promise<void> {
    return this.run([QUEUE_STORE], 'readwrite', async (tx) => {
      for (const id of eventIds) tx.objectStore(QUEUE_STORE).delete(id);
    });
  }

  wipeList(): Promise<void> {
    return this.run([META_STORE, ENTRY_STORE, MARK_STORE], 'readwrite', async (tx) => {
      tx.objectStore(ENTRY_STORE).clear();
      tx.objectStore(MARK_STORE).clear();
      tx.objectStore(META_STORE).delete(LIST_META_KEY);
      tx.objectStore(META_STORE).delete(RETIRED_KEY);
    });
  }

  readDeviceId(): Promise<string | null> {
    return this.run([META_STORE], 'readonly', async (tx) => {
      const found: unknown = await request(tx.objectStore(META_STORE).get(DEVICE_KEY));
      return typeof found === 'string' ? found : null;
    });
  }

  writeDeviceId(deviceId: string): Promise<void> {
    return this.run([META_STORE], 'readwrite', async (tx) => {
      tx.objectStore(META_STORE).put(deviceId, DEVICE_KEY);
    });
  }
}

/** The phone's store, or an `unavailable` StoreError when the browser has no IndexedDB. */
export function openIndexedDbStore(factory: IDBFactory | undefined = globalThis.indexedDB): DoorLocalStore {
  if (!factory) throw new StoreError('unavailable');
  return new IndexedDbDoorStore(factory);
}

/**
 * Last resort of a sign-out whose wipe keeps failing: delete the whole database. This takes the
 * unsent queue with it, so the caller does it only when the queue is empty.
 */
export function deleteDoorDatabase(factory: IDBFactory | undefined = globalThis.indexedDB): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!factory) {
      reject(new StoreError('unavailable'));
      return;
    }
    const deleting = factory.deleteDatabase(DB_NAME);
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(toStoreError(deleting.error));
    deleting.onblocked = () => reject(new StoreError('failed'));
  });
}
