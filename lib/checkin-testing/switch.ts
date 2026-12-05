/**
 * Check-in testing switch: the pure rules (offline-door-checkin spec T2). No Firestore, no
 * network, no clock reads; time is always passed in.
 */

import type { DeployEnv } from '@/lib/checkin-testing/env';

const MS_PER_HOUR = 60 * 60 * 1000;
export const MIN_TESTING_HOURS = 1;
export const MAX_TESTING_HOURS = 336;
/** The longest period the switch can ever be on: 14 days. */
export const MAX_TESTING_MS = MAX_TESTING_HOURS * MS_PER_HOUR;

export interface CheckinTestingPeriod {
  on: boolean;
  startedAt: Date;
  endsAt: Date;
}

export interface CheckinTestingStateDoc {
  env: DeployEnv;
  on: boolean;
  startedAt: Date | null;
  endsAt: Date | null;
  updatedAt: Date;
  updatedByUid: string;
  updatedByEmail: string | null;
}

export interface CheckinTestingLogDoc {
  env: DeployEnv;
  action: 'on' | 'off';
  at: Date;
  endsAt: Date | null;
  byUid: string;
  byEmail: string | null;
}

export type CheckinTestingPlan =
  | { ok: true; state: CheckinTestingStateDoc; log: CheckinTestingLogDoc }
  | { ok: false; error: 'bad-request' | 'bad-duration' };

function isInstant(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

/**
 * True only for the literal `on: true` inside a real period of at most 14 days that contains
 * `now`. The end instant is exclusive, so the switch turns itself off with no write. Anything
 * else (null, a failed read, a hand-edited document, a bad clock) is off.
 */
export function isCheckinTestingOn(state: unknown, now: Date): boolean {
  if (!isInstant(now)) return false;
  if (typeof state !== 'object' || state === null) return false;
  const { on, startedAt, endsAt } = state as Partial<Record<keyof CheckinTestingPeriod, unknown>>; // shape-checked field by field below
  if (on !== true) return false;
  if (!isInstant(startedAt) || !isInstant(endsAt)) return false;
  const start = startedAt.getTime();
  const end = endsAt.getTime();
  if (end <= start || end - start > MAX_TESTING_MS) return false;
  return now.getTime() >= start && now.getTime() < end;
}

function isValidActor(actor: unknown): actor is { uid: string; email: string | null } {
  if (typeof actor !== 'object' || actor === null) return false;
  const { uid, email } = actor as { uid?: unknown; email?: unknown }; // shape-checked below
  return typeof uid === 'string' && uid !== '' && (email === null || typeof email === 'string');
}

/**
 * Validates a switch request and builds the two documents the route writes in one transaction.
 * Turning on needs a whole number of hours from 1 to 336; turning off ignores the duration.
 */
export function planCheckinTestingChange(input: {
  on: unknown;
  durationHours?: unknown;
  now: Date;
  env: DeployEnv;
  actor: { uid: string; email: string | null };
}): CheckinTestingPlan {
  const { on, durationHours, now, env, actor } = input;
  if (typeof on !== 'boolean' || !isInstant(now) || !isValidActor(actor)) {
    return { ok: false, error: 'bad-request' };
  }
  const byEmail = actor.email ?? null;

  if (!on) {
    return {
      ok: true,
      state: {
        env,
        on: false,
        startedAt: null,
        endsAt: null,
        updatedAt: now,
        updatedByUid: actor.uid,
        updatedByEmail: byEmail,
      },
      log: { env, action: 'off', at: now, endsAt: null, byUid: actor.uid, byEmail },
    };
  }

  if (
    typeof durationHours !== 'number' ||
    !Number.isInteger(durationHours) ||
    durationHours < MIN_TESTING_HOURS ||
    durationHours > MAX_TESTING_HOURS
  ) {
    return { ok: false, error: 'bad-duration' };
  }
  const endsAt = new Date(now.getTime() + durationHours * MS_PER_HOUR);
  return {
    ok: true,
    state: {
      env,
      on: true,
      startedAt: now,
      endsAt,
      updatedAt: now,
      updatedByUid: actor.uid,
      updatedByEmail: byEmail,
    },
    log: { env, action: 'on', at: now, endsAt, byUid: actor.uid, byEmail },
  };
}
