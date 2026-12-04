// IndexedDB backend of DoorLocalStore: the platform API directly, no library (spec B10: about 150
// bytes an entry, so 5,000 tickets stay under 1 MB). Every write resolves only when its transaction
// has COMPLETED, so "durably written" means the browser confirmed it. Failures become StoreError
// (quota, unavailable, failed) and never carry scan data.
import type { OfflineEntry } from './decide';
import { mergeEntry, pendingAdmissionDays } from './entry-merge';
import {
  StoreError,
  type DoorLocalStore,
  type QueuedScan,
  type StoredListMeta,
  type StoreFailureKind,
} from './store';

const DB_NAME = 'saoc-door-offline';
const DB_VERSION = 1;
const META_STORE = 'meta';
const ENTRY_STORE = 'entries';
const QUEUE_STORE = 'queue';
const LIST_META_KEY = 'list';
const DEVICE_KEY = 'device';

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

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = factory.open(DB_NAME, DB_VERSION);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      db.createObjectStore(META_STORE);
      db.createObjectStore(ENTRY_STORE, { keyPath: 'k' });
      db.createObjectStore(QUEUE_STORE, { keyPath: 'eventId' });
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => reject(new DOMException('blocked', 'InvalidStateError'));
  });
}

function byScanTime(a: QueuedScan, b: QueuedScan): number {
  if (a.deviceScannedAt !== b.deviceScannedAt) return a.deviceScannedAt < b.deviceScannedAt ? -1 : 1;
  return a.eventId < b.eventId ? -1 : 1;
}

class IndexedDbDoorStore implements DoorLocalStore {
  private opening: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory: IDBFactory) {}

  private database(): Promise<IDBDatabase> {
    this.opening ??= openDatabase(this.factory).catch((error: unknown) => {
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
      const found: unknown = await request(tx.objectStore(META_STORE).get(LIST_META_KEY));
      // Boundary: stored bytes are untrusted after eviction or a version change.
      return isStoredMeta(found) ? found : null;
    });
  }

  writeMeta(meta: StoredListMeta): Promise<void> {
    return this.run([META_STORE], 'readwrite', async (tx) => {
      tx.objectStore(META_STORE).put(meta, LIST_META_KEY);
    });
  }

  getEntry(k: string): Promise<OfflineEntry | null> {
    return this.run([ENTRY_STORE], 'readonly', async (tx) => {
      const found: unknown = await request(tx.objectStore(ENTRY_STORE).get(k));
      return isEntry(found) ? found : null;
    });
  }

  applyList(meta: StoredListMeta, entries: OfflineEntry[], full: boolean): Promise<void> {
    return this.run([META_STORE, ENTRY_STORE, QUEUE_STORE], 'readwrite', async (tx) => {
      const queue = (await request(tx.objectStore(QUEUE_STORE).getAll())) as QueuedScan[]; // our own store, shape written by recordScan
      const pending = pendingAdmissionDays(queue);
      const entryStore = tx.objectStore(ENTRY_STORE);
      if (full) entryStore.clear();
      for (const entry of entries) entryStore.put(mergeEntry(entry, pending.get(entry.k)));
      tx.objectStore(META_STORE).put(meta, LIST_META_KEY);
    });
  }

  recordScan(scan: QueuedScan, entryAfter: OfflineEntry | null): Promise<void> {
    return this.run([ENTRY_STORE, QUEUE_STORE], 'readwrite', async (tx) => {
      tx.objectStore(QUEUE_STORE).put(scan);
      if (entryAfter !== null) tx.objectStore(ENTRY_STORE).put(entryAfter);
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
    return this.run([META_STORE, ENTRY_STORE], 'readwrite', async (tx) => {
      tx.objectStore(ENTRY_STORE).clear();
      tx.objectStore(META_STORE).delete(LIST_META_KEY);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoredMeta(value: unknown): value is StoredListMeta {
  if (!isRecord(value)) return false;
  return (
    typeof value['showId'] === 'string' &&
    typeof value['salt'] === 'string' &&
    typeof value['iterations'] === 'number' &&
    typeof value['grantExpiresAt'] === 'string' &&
    typeof value['uid'] === 'string' &&
    typeof value['cursor'] === 'string' &&
    typeof value['listStamp'] === 'string' &&
    typeof value['complete'] === 'boolean' &&
    typeof value['listDay'] === 'string' &&
    typeof value['clockOffsetMs'] === 'number' &&
    Array.isArray(value['daySelectionTypes']) &&
    isRecord(value['excludedDaysByType'])
  );
}

function isEntry(value: unknown): value is OfflineEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value['k'] === 'string' &&
    typeof value['t'] === 'string' &&
    (value['s'] === 'paid' || value['s'] === 'checked-in' || value['s'] === 'void') &&
    Array.isArray(value['c']) &&
    typeof value['x'] === 'boolean'
  );
}

/** The phone's store, or an `unavailable` StoreError when the browser has no IndexedDB. */
export function openIndexedDbStore(factory: IDBFactory | undefined = globalThis.indexedDB): DoorLocalStore {
  if (!factory) throw new StoreError('unavailable');
  return new IndexedDbDoorStore(factory);
}
