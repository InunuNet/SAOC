// The door-test half of the manifest (spec row M15). When check-in testing is on for the request's
// environment, the list carries the testing header and that environment's `doorTestTickets` as
// `z: true` entries. Testing off, an unknown environment, or live inside the real show window
// serve neither: the phone then holds real tickets only. Server only (Admin SDK).
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

import { isTestBookingRef } from '@/lib/booking-ref-normalize';
import { isStoredEnv, type DeployEnv } from '@/lib/checkin-testing/env';
import { getCheckinTestingState } from '@/lib/checkin-testing/resolve';
import { isCheckinTestingOn } from '@/lib/checkin-testing/switch';
import { initAdmin } from '@/lib/firebase-admin';

import { deriveDoorKey } from './door-key';
import { doorKeyParamsOf, type DoorConfig, type ManifestTesting, type TestingSource } from './manifest-build';
import type { OfflineEntry } from './manifest-entry';

const DOOR_TEST_TICKETS_COLLECTION = 'doorTestTickets';
const HEX64 = /^[0-9a-f]{64}$/;
const DAY_KEY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const TEST_TICKET_PAGE_SIZE = 200;
/** A safety bound, never a silent cap: reaching it makes the manifest report `complete: false`. */
const MAX_TEST_TICKETS = 5000;

export type TestTicketSource = (config: DoorConfig) => Promise<TestTicketRead>;

export interface TestTicketRead {
  entries: OfflineEntry[];
  /** False when the safety bound stopped the read: the phone must not count the list complete. */
  complete: boolean;
}

export interface TestTicketSourceDeps extends Pick<ManifestTestingDeps, 'env' | 'db'> {
  pageSize?: number;
  maxTickets?: number;
}

export interface ManifestTestingDeps {
  env: DeployEnv;
  serverNow: Date;
  /** The real show window; on live, testing is served only outside it (unknown window = inside). */
  window: { startDate: Date; endDate: Date } | null;
  readTesting?: typeof getCheckinTestingState;
  db?: Firestore;
}

function inRealShow(now: Date, window: ManifestTestingDeps['window']): boolean {
  if (window === null) return true;
  return now.getTime() >= window.startDate.getTime() && now.getTime() <= window.endDate.getTime();
}

function admittedDays(checkIns: unknown): string[] {
  if (typeof checkIns !== 'object' || checkIns === null) return [];
  return Object.keys(checkIns).filter((day) => DAY_KEY_SHAPE.test(day)).sort();
}

/** The testing header for this request, or null (the safe answer) when testing may not be served. */
export function createTestingSource(deps: ManifestTestingDeps): TestingSource {
  const { env, window } = deps;
  return async (serverNow: Date): Promise<ManifestTesting | null> => {
    if (!isStoredEnv(env)) return null;
    if (env === 'live' && inRealShow(serverNow, window)) return null;
    const state = await (deps.readTesting ?? getCheckinTestingState)(env, serverNow);
    if (state === null || !isCheckinTestingOn(state, serverNow)) return null;
    return { on: true, startedAt: state.startedAt.toISOString(), endsAt: state.endsAt.toISOString() };
  };
}

async function entryOf(
  db: Firestore,
  id: string,
  data: Record<string, unknown>,
  config: DoorConfig
): Promise<OfflineEntry | null> {
  const reference = data['bookingRef'];
  if (typeof reference !== 'string' || !isTestBookingRef(reference)) return null;
  const type = data['ticketType'];
  if (typeof type !== 'string' || type === '') return null;
  const status = data['status'];
  if (status !== 'paid' && status !== 'checked-in') return null;
  const params = doorKeyParamsOf(config);
  const stored = data['doorKey'];
  let key: string;
  if (typeof stored === 'string' && HEX64.test(stored) && data['doorKeyParams'] === params) {
    key = stored;
  } else {
    key = await deriveDoorKey(reference, config.salt, config.iterations);
    // The batch route finds a test ticket by this key, so it is stored beside the ticket.
    await db.collection(DOOR_TEST_TICKETS_COLLECTION).doc(id).update({ doorKey: key, doorKeyParams: params });
  }
  const chosenDay = data['chosenDay'];
  return {
    k: key,
    t: type,
    s: status,
    d: typeof chosenDay === 'string' ? chosenDay : null,
    c: admittedDays(data['checkIns']),
    x: false,
    z: true,
  };
}

/** This environment's door-test tickets as `z: true` entries, paged to the end. Never reads real tickets. */
export function createTestTicketSource(deps: TestTicketSourceDeps): TestTicketSource {
  const pageSize = deps.pageSize ?? TEST_TICKET_PAGE_SIZE;
  const maxTickets = deps.maxTickets ?? MAX_TEST_TICKETS;
  return async (config: DoorConfig): Promise<TestTicketRead> => {
    const db = deps.db ?? getFirestore(initAdmin());
    const entries: OfflineEntry[] = [];
    let seen = 0;
    let after: string | null = null;
    for (;;) {
      let query = db
        .collection(DOOR_TEST_TICKETS_COLLECTION)
        .where('env', '==', deps.env)
        .orderBy('__name__')
        .limit(pageSize);
      if (after !== null) query = query.startAfter(after);
      const snapshot = await query.get();
      for (const doc of snapshot.docs) {
        seen += 1;
        const entry = await entryOf(db, doc.id, doc.data(), config);
        if (entry !== null) entries.push(entry);
      }
      if (snapshot.docs.length < pageSize) return { entries, complete: true };
      if (seen >= maxTickets) return { entries, complete: false };
      after = snapshot.docs[snapshot.docs.length - 1].id;
    }
  };
}
