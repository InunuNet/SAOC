/**
 * Server-only resolver for the check-in testing switch. Every door-staff gate asks it, through
 * lib/checkin-testing/request.ts. A read that fails, or a document that is missing or malformed,
 * means testing is OFF: the switch can only ever open the door, so a fault must close it.
 * Per-instance 60-second cache, so a gate costs at most one Firestore read a minute per
 * environment.
 */

import { getFirestore } from 'firebase-admin/firestore';

import type { DeployEnv } from '@/lib/checkin-testing/env';
import type { CheckinTestingPeriod } from '@/lib/checkin-testing/switch';
import { initAdmin } from '@/lib/firebase-admin';

export const CHECKIN_TESTING_COLLECTION = 'checkinTesting';
export const CHECKIN_TESTING_LOG_COLLECTION = 'checkinTestingLog';
export const CHECKIN_TESTING_CACHE_MS = 60 * 1000;

type StoredDoc = Record<string, unknown> | undefined;
export type CheckinTestingDocReader = (env: DeployEnv) => Promise<StoredDoc>;

interface CacheEntry {
  readAt: number;
  state: CheckinTestingPeriod | null;
}

const cache = new Map<DeployEnv, CacheEntry>();

async function readFromFirestore(env: DeployEnv): Promise<StoredDoc> {
  const snapshot = await getFirestore(initAdmin()).collection(CHECKIN_TESTING_COLLECTION).doc(env).get();
  return snapshot.exists ? snapshot.data() : undefined;
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { toDate?: unknown }).toDate === 'function' // duck-typed Firestore Timestamp, as lib/firestore-serialization.ts
  ) {
    return (value as { toDate: () => Date }).toDate(); // function presence checked on the line above
  }
  return null;
}

function toPeriod(data: StoredDoc, env: DeployEnv): CheckinTestingPeriod | null {
  // A document that names another environment (or none) is never this environment's switch.
  if (!data || data.env !== env || data.on !== true) return null;
  const startedAt = toDate(data.startedAt);
  const endsAt = toDate(data.endsAt);
  if (!startedAt || !endsAt) return null;
  return { on: true, startedAt, endsAt };
}

/**
 * The stored period for `env`, or null when it is off, missing or unreadable. The caller passes
 * the result to `isCheckinTestingOn(state, now)`, which also enforces the end time and the
 * 14-day ceiling. `readDoc` is injectable for tests. `fresh` skips the per-instance cache read
 * (and refreshes it): the owner's settings page and switch route use it, because the instance
 * that handled the write is not always the instance that serves the next page load.
 */
export async function getCheckinTestingState(
  env: DeployEnv,
  now: Date,
  readDoc: CheckinTestingDocReader = readFromFirestore,
  options: { fresh?: boolean } = {},
): Promise<CheckinTestingPeriod | null> {
  const nowMs = now.getTime();
  const cached = cache.get(env);
  if (!options.fresh && cached && nowMs >= cached.readAt && nowMs - cached.readAt < CHECKIN_TESTING_CACHE_MS) {
    return cached.state;
  }
  try {
    const state = toPeriod(await readDoc(env), env);
    cache.set(env, { readAt: nowMs, state });
    return state;
  } catch (error) {
    // Fail closed, and do not cache the failure: the next gate tries the read again.
    console.error('[checkin-testing] Switch read failed, treating testing as off:', {
      operation: 'read checkinTesting',
      env,
      exceptionType: error instanceof Error ? error.name : typeof error,
    });
    cache.delete(env);
    return null;
  }
}

/** Drops this instance's cached state for `env`, called after the switch route writes. */
export function clearCheckinTestingCache(env: DeployEnv): void {
  cache.delete(env);
}
