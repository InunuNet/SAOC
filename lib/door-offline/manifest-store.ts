// Firestore adapter for the door manifest (Admin SDK, server only). Converts Timestamps to Date
// before anything reaches toManifestEntry, and writes only `doorKey` on tickets and one
// `doorConfig/{showId}` document.
import { randomBytes } from 'node:crypto';

import {
  FieldValue,
  getFirestore,
  type Firestore,
  Timestamp,
  type DocumentData,
  type QuerySnapshot,
} from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';

import {
  DEFAULT_KEY_ITERATIONS,
  deriveTicketKey,
  doorKeyParamsOf,
  type DoorConfig,
  type DoorKeyUpdate,
  type ManifestStore,
  type SaveDoorKeysOptions,
  type StoredTicket,
  type StoreRead,
} from './manifest-build';

const TICKETS_COLLECTION = 'tickets';
const DOOR_CONFIG_COLLECTION = 'doorConfig';
const STAMP_KEYS_COLLECTION = 'doorStampKeys';
const STAMP_KEY_BYTES = 32;
const STAMP_KEY_HEX = /^[0-9a-f]{64}$/;
const SALT_BYTES = 16;
const SALT_HEX = /^[0-9a-f]{32}$/;
const FIRESTORE_ALREADY_EXISTS = 6;
/** Firestore allows 500 writes per batch; stay well under it. */
const BACKFILL_BATCH_SIZE = 400;

const FIRESTORE_FAILED_PRECONDITION = 9;

function countSkipped(options: SaveDoorKeysOptions | undefined, count: number): void {
  if (options?.report && count > 0) options.report.skipped += count;
}

async function currentKeyParams(db: Firestore, showId: string): Promise<string | null> {
  const data = (await db.collection(DOOR_CONFIG_COLLECTION).doc(showId).get()).data();
  const salt = data?.['salt'];
  const iterations = data?.['iterations'];
  if (typeof salt !== 'string' || typeof iterations !== 'number') return null;
  return doorKeyParamsOf({ salt, iterations });
}

function keyWrite(update: DoorKeyUpdate): Record<string, unknown> {
  return {
    doorKey: update.doorKey,
    doorKeyParams: update.doorKeyParams,
    // Ruling A: a ticket left out of a list (key cap) must arrive in a later delta.
    doorUpdatedAt: FieldValue.serverTimestamp(),
  };
}

function precondition(update: DoorKeyUpdate): { lastUpdateTime: Timestamp } | undefined {
  // The adapter only ever hands out Timestamps as versions; anything else carries no precondition.
  return update.updateTime instanceof Timestamp ? { lastUpdateTime: update.updateTime } : undefined;
}

/** One batch with preconditions; if any fails, retry one by one so only that ticket is skipped. */
async function writeGuarded(
  db: Firestore,
  updates: DoorKeyUpdate[],
  options: SaveDoorKeysOptions | undefined
): Promise<void> {
  if (updates.length === 0) return;
  const ref = (update: DoorKeyUpdate) => db.collection(TICKETS_COLLECTION).doc(update.id);
  const batch = db.batch();
  for (const update of updates) {
    const pre = precondition(update);
    if (pre) batch.update(ref(update), keyWrite(update), pre);
    else batch.update(ref(update), keyWrite(update));
  }
  try {
    await batch.commit();
    return;
  } catch (error) {
    if ((error as { code?: unknown }).code !== FIRESTORE_FAILED_PRECONDITION) throw error; // Firestore errors carry a numeric code
  }
  for (const update of updates) {
    const pre = precondition(update);
    try {
      await (pre ? ref(update).update(keyWrite(update), pre) : ref(update).update(keyWrite(update)));
    } catch (error) {
      if ((error as { code?: unknown }).code !== FIRESTORE_FAILED_PRECONDITION) throw error; // numeric Firestore code
      await retryOnce(db, ref(update), update, options);
    }
  }
}

/** The key to write on the retry: the planned one, or one re-derived when the reference changed. */
async function keyForRetry(
  db: Firestore,
  update: DoorKeyUpdate,
  currentRef: unknown,
  options: SaveDoorKeysOptions | undefined
): Promise<DoorKeyUpdate | null> {
  if (update.bookingRef === undefined || currentRef === update.bookingRef) return update;
  if (typeof currentRef !== 'string' || options?.showId === undefined) return null;
  const config = (await db.collection(DOOR_CONFIG_COLLECTION).doc(options.showId).get()).data();
  const salt = config?.['salt'];
  const iterations = config?.['iterations'];
  if (typeof salt !== 'string' || typeof iterations !== 'number') return null;
  const doorKeyParams = doorKeyParamsOf({ salt, iterations });
  if (doorKeyParams !== update.doorKeyParams) return null;
  return { ...update, bookingRef: currentRef, doorKey: await deriveTicketKey(currentRef, salt, iterations) };
}

/**
 * A ticket changed after it was read (a flag write that does not touch doorUpdatedAt): read its
 * current version and write the key once more. When its booking reference changed, the key is
 * derived again from the new one and reported in `options.report.rekeyed`. A second failure is
 * counted, never retried again.
 */
async function retryOnce(
  db: Firestore,
  ticketRef: FirebaseFirestore.DocumentReference,
  planned: DoorKeyUpdate,
  options: SaveDoorKeysOptions | undefined
): Promise<void> {
  const snapshot = await ticketRef.get();
  const current = snapshot.exists ? snapshot.updateTime : undefined;
  const update = snapshot.exists ? await keyForRetry(db, planned, snapshot.data()?.['bookingRef'], options) : null;
  if (!(current instanceof Timestamp) || update === null) {
    countSkipped(options, 1);
    return;
  }
  try {
    await ticketRef.update(keyWrite(update), { lastUpdateTime: current });
    if (update !== planned && options?.report?.rekeyed) options.report.rekeyed[update.id] = update.doorKey;
  } catch (error) {
    if ((error as { code?: unknown }).code !== FIRESTORE_FAILED_PRECONDITION) throw error; // numeric Firestore code
    countSkipped(options, 1);
  }
}

function toDate(value: unknown): Date | null {
  if (value instanceof Timestamp) return value.toDate();
  if (value instanceof Date) return value;
  return null;
}

function toDateMap(value: unknown): Record<string, Date> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const out: Record<string, Date> = {};
  for (const [key, entry] of Object.entries(value)) {
    const date = toDate(entry);
    if (date !== null) out[key] = date;
  }
  return out;
}

function toStoredTicket(id: string, data: DocumentData, updateTime: Timestamp | null): StoredTicket {
  return {
    id,
    ...(updateTime ? { updateTime } : {}),
    data: {
      bookingRef: data['bookingRef'],
      showId: data['showId'],
      ticketType: data['ticketType'],
      status: data['status'],
      chosenDay: data['chosenDay'],
      checkIns: toDateMap(data['checkIns']),
      checkedInAt: toDate(data['checkedInAt']),
      voidedAt: toDate(data['voidedAt']),
      issuedInTestMode: data['issuedInTestMode'],
      doorKey: data['doorKey'],
      doorKeyParams: data['doorKeyParams'],
    },
  };
}

/** The fresher of two snapshots of one document; equal or unknown freshness: the later query. */
function fresher(older: Seen, newer: Seen): Seen {
  const a = older.ticket.updateTime?.toMillis();
  const b = newer.ticket.updateTime?.toMillis();
  if (a === undefined || b === undefined) return newer.readMs >= older.readMs ? newer : older;
  if (a === b) return newer.readMs >= older.readMs ? newer : older;
  return a > b ? older : newer;
}

interface Seen {
  ticket: StoredTicket;
  readMs: number;
}

function toRead(snapshots: QuerySnapshot[]): StoreRead {
  const byId = new Map<string, Seen>();
  for (const snapshot of snapshots) {
    const readMs = snapshot.readTime.toDate().getTime();
    for (const doc of snapshot.docs) {
      const seen: Seen = { ticket: toStoredTicket(doc.id, doc.data(), doc.updateTime ?? null), readMs };
      const prior = byId.get(doc.id);
      byId.set(doc.id, prior === undefined ? seen : fresher(prior, seen));
    }
  }
  // The earliest read time: a delta cursor may only ever be too early (re-sent entries are
  // harmless upserts), never too late.
  const readTime = new Date(Math.min(...snapshots.map((s) => s.readTime.toDate().getTime())));
  return { readTime, tickets: [...byId.values()].map((seen) => seen.ticket) };
}

export function createFirestoreManifestStore(): ManifestStore {
  const db = getFirestore(initAdmin());
  return {
    async getOrCreateConfig(showId: string): Promise<DoorConfig> {
      const ref = db.collection(DOOR_CONFIG_COLLECTION).doc(showId);
      const existing = await ref.get();
      if (!existing.exists) {
        try {
          await ref.create({
            salt: randomBytes(SALT_BYTES).toString('hex'),
            iterations: DEFAULT_KEY_ITERATIONS,
            createdAt: FieldValue.serverTimestamp(),
            // Anything that later changes salt or iterations must set this in the same write.
            paramsChangedAt: FieldValue.serverTimestamp(),
          });
        } catch (error) {
          // A concurrent first call created it: reuse theirs, never overwrite.
          if ((error as { code?: unknown }).code !== FIRESTORE_ALREADY_EXISTS) throw error; // Firestore errors carry a numeric code
        }
      }
      const snapshot = await ref.get();
      const data = snapshot.data();
      const salt = data?.['salt'];
      const iterations = data?.['iterations'];
      if (typeof salt !== 'string' || !SALT_HEX.test(salt)) throw new Error('doorConfig: salt is malformed');
      if (typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < 1) {
        throw new Error('doorConfig: iterations is malformed');
      }
      return {
        salt,
        iterations,
        paramsChangedAt: toDate(data?.['paramsChangedAt']) ?? toDate(data?.['createdAt']),
        readTime: toDate(snapshot.readTime) ?? undefined,
      };
    },

    async getOrCreateStampKey(showId: string): Promise<string> {
      const ref = db.collection(STAMP_KEYS_COLLECTION).doc(showId);
      // One transaction: read, then create() only when absent. A concurrent first call makes
      // create() fail (code 6) or the transaction retry and see the winner's key; never overwrite.
      const key = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) return snap.get('key');
        const fresh = randomBytes(STAMP_KEY_BYTES).toString('hex');
        tx.create(ref, { key: fresh, createdAt: FieldValue.serverTimestamp() });
        return fresh;
      });
      if (typeof key !== 'string' || !STAMP_KEY_HEX.test(key)) {
        throw new Error('doorStampKeys: key is malformed');
      }
      return key;
    },

    async readAll(showId: string): Promise<StoreRead> {
      return toRead([await db.collection(TICKETS_COLLECTION).where('showId', '==', showId).get()]);
    },

    async readDelta(showId: string, cursor: Date, purchasedAfter: Date): Promise<StoreRead> {
      const tickets = db.collection(TICKETS_COLLECTION);
      const [updated, purchased] = await Promise.all([
        tickets.where('showId', '==', showId).where('doorUpdatedAt', '>', Timestamp.fromDate(cursor)).get(),
        tickets.where('showId', '==', showId).where('purchasedAt', '>', Timestamp.fromDate(purchasedAfter)).get(),
      ]);
      return toRead([updated, purchased]);
    },

    async saveDoorKeys(updates: DoorKeyUpdate[], options?: SaveDoorKeysOptions): Promise<void> {
      for (let i = 0; i < updates.length; i += BACKFILL_BATCH_SIZE) {
        let batch = updates.slice(i, i + BACKFILL_BATCH_SIZE);
        if (options?.showId !== undefined) {
          // Re-read the config before each batch: a key made under parameters that have since
          // changed must never be written over a newer one.
          const current = await currentKeyParams(db, options.showId);
          const live = batch.filter((update) => update.doorKeyParams === current);
          countSkipped(options, batch.length - live.length);
          batch = live;
        }
        await writeGuarded(db, batch, options);
      }
    },
  };
}
