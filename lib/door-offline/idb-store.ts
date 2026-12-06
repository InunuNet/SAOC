// IndexedDB backend of DoorLocalStore: the platform API directly, no library (spec B10: about 150
// bytes an entry, so 5,000 tickets stay under 1 MB). Every write resolves only when its transaction
// has COMPLETED, so "durably written" means the browser confirmed it. Failures become StoreError
// (quota, unavailable, failed) and never carry scan data.
import { isDay, isEntry, isLastParams, isMark, isStoredMeta } from './stored-validate';
import {
  markId,
  markIsExpired,
  offDayAfterApply,
  paramsOf,
  StoreError,
  type ApplyListInput,
  type DecisionPlan,
  type DecisionSnapshot,
  type DoorLocalStore,
  type OfflineScanResult,
  type PreparedScan,
  type QueuedScan,
  type StoredListMeta,
  type StoredState,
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
const QUEUE_SEQ_KEY = 'queueSeq';
const SIGNED_OUT_KEY = 'signedOut';
const LAST_PARAMS_KEY = 'lastParams';
const OFFLINE_OFF_KEY = 'offlineOffDay';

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

/** Every marked day of one key, read inside `tx`. */
async function marksOf(tx: IDBTransaction, k: string): Promise<string[]> {
  const range = IDBKeyRange.bound(`${k}|`, `${k}|￿`);
  const found: unknown[] = await request(tx.objectStore(MARK_STORE).getAll(range));
  return found.filter(isMark).map((mark) => mark.day).sort();
}

/** The stored list (invalid reads as absent) and the signed-out marker, inside `tx`. */
async function readListAndMarker(tx: IDBTransaction): Promise<{ meta: StoredListMeta | null; signedOut: boolean }> {
  const store = tx.objectStore(META_STORE);
  const [found, marker]: [unknown, unknown] = await Promise.all([
    request(store.get(LIST_META_KEY)),
    request(store.get(SIGNED_OUT_KEY)),
  ]);
  // Boundary: stored bytes are untrusted after eviction or a version change.
  return { meta: isStoredMeta(found) ? found : null, signedOut: marker === true };
}

async function readOfflineOffDay(tx: IDBTransaction): Promise<string | null> {
  const found: unknown = await request(tx.objectStore(META_STORE).get(OFFLINE_OFF_KEY));
  return isDay(found) ? found : null;
}

/** Marks of earlier days than the 7 kept ones go; only a full list apply calls this. */
async function pruneMarks(tx: IDBTransaction, listDay: string): Promise<void> {
  const markStore = tx.objectStore(MARK_STORE);
  const all: unknown[] = await request(markStore.getAll());
  for (const mark of all) if (isMark(mark) && markIsExpired(mark.day, listDay)) markStore.delete(mark.id);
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
      db.onversionchange = () => {
        db.close();
        onClosed(); // the next use opens a fresh connection
      };
      resolve(db);
    };
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => reject(new DOMException('blocked', 'InvalidStateError'));
  });
}

/** A queue row as stored: the scan plus the phone's own insertion counter (never sent). */
type StoredScan = QueuedScan & { seq?: number };

// Scan time first; scans in the same millisecond keep the order they were decided in (the
// persisted counter), never the random event id.
function byScanOrder(a: StoredScan, b: StoredScan): number {
  if (a.deviceScannedAt !== b.deviceScannedAt) return a.deviceScannedAt < b.deviceScannedAt ? -1 : 1;
  return (a.seq ?? 0) - (b.seq ?? 0);
}

function withoutSeq(row: StoredScan): QueuedScan {
  const { seq: _seq, ...scan } = row;
  return scan;
}

/** Test (`z`) entries are never delta-merged: every response carries the whole current set. */
async function dropTestEntries(entryStore: IDBObjectStore): Promise<void> {
  const all: unknown[] = await request(entryStore.getAll());
  for (const entry of all) {
    if (isEntry(entry) && entry.z === true) entryStore.delete(entry.k);
  }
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

  readState(): Promise<StoredState> {
    return this.run([META_STORE], 'readonly', async (tx) => {
      const { meta, signedOut } = await readListAndMarker(tx);
      return { meta: signedOut ? null : meta, signedOut, offlineOffDay: await readOfflineOffDay(tx) };
    });
  }

  applyList(input: ApplyListInput): Promise<'applied' | 'signed-out'> {
    const { meta, entries, full, signedOutAtStart } = input;
    return this.run([META_STORE, ENTRY_STORE, MARK_STORE], 'readwrite', async (tx) => {
      const metaStore = tx.objectStore(META_STORE);
      const { signedOut } = await readListAndMarker(tx);
      if (signedOut && !signedOutAtStart) return 'signed-out'; // signed out during this pull: write nothing
      if (signedOut) metaStore.delete(SIGNED_OUT_KEY);
      const last: unknown = await request(metaStore.get(LAST_PARAMS_KEY));
      const offDay = offDayAfterApply(isLastParams(last) ? last : null, meta, full);
      if (offDay !== null) metaStore.put(offDay, OFFLINE_OFF_KEY);
      metaStore.put({ params: paramsOf(meta), day: meta.listDay }, LAST_PARAMS_KEY);
      const entryStore = tx.objectStore(ENTRY_STORE);
      if (full) {
        entryStore.clear();
        await pruneMarks(tx, meta.listDay);
      }
      if (!full) await dropTestEntries(entryStore);
      for (const entry of entries) entryStore.put(entry);
      metaStore.put(meta, LIST_META_KEY);
      return 'applied';
    });
  }

  recordDecision(
    prepared: PreparedScan,
    plan: (snapshot: DecisionSnapshot) => DecisionPlan
  ): Promise<OfflineScanResult> {
    return this.run([META_STORE, ENTRY_STORE, QUEUE_STORE, MARK_STORE], 'readwrite', async (tx) => {
      // Everything is read INSIDE this transaction: the check and the write cannot be split by
      // another scan, another tab or a sync (IndexedDB serialises overlapping readwrite scopes).
      const { meta, signedOut } = await readListAndMarker(tx);
      const rawEntry: unknown = await request(tx.objectStore(ENTRY_STORE).get(prepared.k));
      const decided = plan({
        meta,
        signedOut,
        offlineOffDay: await readOfflineOffDay(tx),
        entry: isEntry(rawEntry) ? rawEntry : null,
        markedDays: await marksOf(tx, prepared.k),
      });
      const { write } = decided;
      if (write === null) return decided.result;
      const storedSeq: unknown = await request(tx.objectStore(META_STORE).get(QUEUE_SEQ_KEY));
      const seq = (typeof storedSeq === 'number' ? storedSeq : 0) + 1;
      tx.objectStore(META_STORE).put(seq, QUEUE_SEQ_KEY);
      tx.objectStore(QUEUE_STORE).put({ ...write.scan, seq });
      if (write.mark !== null) {
        tx.objectStore(MARK_STORE).put({ id: markId(write.mark.k, write.mark.day), k: write.mark.k, day: write.mark.day });
      }
      if (write.lastSeenMs !== null && meta !== null) {
        tx.objectStore(META_STORE).put({ ...meta, lastSeenMs: write.lastSeenMs }, LIST_META_KEY);
      }
      return decided.result;
    });
  }

  markAdmitted(k: string, day: string): Promise<void> {
    return this.run([MARK_STORE], 'readwrite', async (tx) => {
      tx.objectStore(MARK_STORE).put({ id: markId(k, day), k, day });
    });
  }

  setOfflineOffDay(day: string): Promise<void> {
    return this.run([META_STORE], 'readwrite', async (tx) => {
      const current = await readOfflineOffDay(tx);
      if (current === null || current < day) tx.objectStore(META_STORE).put(day, OFFLINE_OFF_KEY);
    });
  }

  setSignedOut(): Promise<void> {
    return this.run([META_STORE], 'readwrite', async (tx) => {
      tx.objectStore(META_STORE).put(true, SIGNED_OUT_KEY);
    });
  }

  queuedScans(limit: number): Promise<QueuedScan[]> {
    return this.run([QUEUE_STORE], 'readonly', async (tx) => {
      const all = (await request(tx.objectStore(QUEUE_STORE).getAll())) as StoredScan[]; // our own store, shape written by recordDecision
      return all.sort(byScanOrder).slice(0, limit).map(withoutSeq);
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

/** The phone's store, or an `unavailable` StoreError when the browser has no IndexedDB. */
export function openIndexedDbStore(factory: IDBFactory | undefined = globalThis.indexedDB): DoorLocalStore {
  if (!factory) throw new StoreError('unavailable');
  return new IndexedDbDoorStore(factory);
}
