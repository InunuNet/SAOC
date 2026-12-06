// The check a door lead runs before the doors open (offline door plan F8, spec B11 and B12):
// worker active, page and files stored, ticket list complete and current, storage kept, queue
// empty. This module only answers yes or no for each; the page shows no sentence for it (spec B9
// G4, "ready for offline" has no approved wording or visual).
import type { DoorState } from '@/lib/door-offline/controller';
import type { ShellStatus } from '@/lib/door-offline/door-shell';
import type { StoredListMeta } from '@/lib/door-offline/store';
import { sastDay } from '@/lib/door-offline/sync';

export interface DoorReadiness {
  ready: boolean;
  workerActive: boolean;
  shellComplete: boolean;
  /** The list belongs to this staff account and every ticket is in it. */
  listComplete: boolean;
  /**
   * The list is of today's show day, the offline grant has not run out, the clock is trusted, no
   * sign-in is owed and offline decisions are not switched off for the day. These are the same
   * conditions offline-scan.ts needs before it decides a scan.
   */
  listCurrent: boolean;
  /** The browser agreed to keep the data (navigator.storage.persist()). */
  persisted: boolean;
  queueEmpty: boolean;
}

export const NOT_READY: DoorReadiness = {
  ready: false,
  workerActive: false,
  shellComplete: false,
  listComplete: false,
  listCurrent: false,
  persisted: false,
  queueEmpty: false,
};

export type ListMeta = Pick<
  StoredListMeta,
  'uid' | 'complete' | 'pending' | 'grantExpiresAt' | 'clockOffsetMs' | 'listDay'
>;

export function evaluateDoorReadiness(input: {
  shell: ShellStatus;
  meta: ListMeta | null;
  sessionUid: string;
  state: DoorState;
  queued: number;
  nowMs: number;
}): DoorReadiness {
  const { shell, meta, sessionUid, state, queued, nowMs } = input;
  const listComplete = meta !== null && meta.uid === sessionUid && meta.complete && meta.pending === 0;
  const grantEnd = meta === null ? Number.NaN : Date.parse(meta.grantExpiresAt);
  // The scanner's own clock (effectiveNowMs in scan-plan.ts): the phone clock plus the last
  // measured distance to the server.
  const serverNow = nowMs + (meta?.clockOffsetMs ?? 0);
  const listCurrent =
    listComplete &&
    meta !== null &&
    meta.listDay === sastDay(serverNow) &&
    grantEnd > serverNow &&
    !state.clockWarning &&
    !state.signInNeeded &&
    !state.offlineOff;
  const checks = {
    workerActive: shell.workerActive,
    shellComplete: shell.shellComplete,
    listComplete,
    listCurrent,
    persisted: !state.notPersistent && state.storageFailure === null,
    queueEmpty: queued === 0,
  };
  return { ready: Object.values(checks).every(Boolean), ...checks };
}
