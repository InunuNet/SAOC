// Firestore adapter for the door manifest (Admin SDK, server only). Converts Timestamps to Date
// before anything reaches toManifestEntry, and writes only `doorKey` on tickets and one
// `doorConfig/{showId}` document.
import { randomBytes } from 'node:crypto';

import {
  FieldValue,
  getFirestore,
  Timestamp,
  type DocumentData,
  type QuerySnapshot,
} from 'firebase-admin/firestore';

import { initAdmin } from '@/lib/firebase-admin';

import {
  DEFAULT_KEY_ITERATIONS,
  type DoorConfig,
  type DoorKeyUpdate,
  type ManifestStore,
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

function toStoredTicket(id: string, data: DocumentData): StoredTicket {
  return {
    id,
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

function toRead(snapshots: QuerySnapshot[]): StoreRead {
  const byId = new Map<string, StoredTicket>();
  for (const snapshot of snapshots) {
    for (const doc of snapshot.docs) byId.set(doc.id, toStoredTicket(doc.id, doc.data()));
  }
  // The earliest read time: a delta cursor may only ever be too early (re-sent entries are
  // harmless upserts), never too late.
  const readTime = new Date(Math.min(...snapshots.map((s) => s.readTime.toDate().getTime())));
  return { readTime, tickets: [...byId.values()] };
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

    async saveDoorKeys(updates: DoorKeyUpdate[]): Promise<void> {
      for (let i = 0; i < updates.length; i += BACKFILL_BATCH_SIZE) {
        const batch = db.batch();
        for (const update of updates.slice(i, i + BACKFILL_BATCH_SIZE)) {
          batch.update(db.collection(TICKETS_COLLECTION).doc(update.id), {
            doorKey: update.doorKey,
            doorKeyParams: update.doorKeyParams,
            // Ruling A: a ticket left out of a list (key cap) must arrive in a later delta.
            doorUpdatedAt: FieldValue.serverTimestamp(),
          });
        }
        await batch.commit();
      }
    },
  };
}
