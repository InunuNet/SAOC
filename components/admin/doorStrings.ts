import type { DoorState } from '@/lib/door-offline/controller';
import type { DoorReadiness } from '@/lib/door-offline/readiness';

// Door wording B1-B14, approved by Brad on 2026-12-06. Printed exactly as written, punctuation
// included. {n} and {time} are filled by the functions below.
export const DOOR_COPY = {
  modeOnline: 'Online',
  modeOffline: "Offline: checking from this phone's list",
  storageFailure: "This phone can't save scans. Use another phone.",
  listNotReady: 'Ticket list not ready. Stay online until it downloads.',
  clockWrong: 'Phone clock is wrong. Set date and time to automatic.',
  offlineOff: 'Offline checking is off. Sign in online to switch it back on.',
  notPersistent: "This browser won't keep scans. Use the home-screen app, not a private tab.",
  offlineTimeUp: 'Offline time is up. Get signal and sign in again.',
  scanNotSaved: 'Not saved. This visitor is not checked in. Use another phone.',
  notOnList: "Not on this phone's list. It may be a new ticket: send them to the ticket desk.",
  refunded: 'This ticket was refunded and is no longer valid.',
  practiceAdmit: 'PRACTICE TICKET: not a real entry',
  listStale: 'Ticket list is out of date. Get signal soon.',
  cannotCheck: "This phone can't check tickets right now. Use another phone.",
  practiceHeading: 'Practice tickets',
  practiceSubmit: 'Issue practice ticket',
} as const;

const SIGN_IN_NEEDED_COPY = 'Sign in again: {n} {scans} not sent yet';
const QUEUE_COPY = '{n} {scans} waiting to send';
const LAST_SYNC_COPY = 'Last synced {time}';

function scansNoun(n: number): string {
  return n === 1 ? 'scan' : 'scans';
}

export function queueLine(queued: number): string {
  return QUEUE_COPY.replace('{n}', String(queued)).replace('{scans}', scansNoun(queued));
}

export function lastSyncLine(time: string): string {
  return LAST_SYNC_COPY.replace('{time}', time);
}

export function modeLine(mode: DoorState['mode']): string {
  return mode === 'offline' ? DOOR_COPY.modeOffline : DOOR_COPY.modeOnline;
}

/**
 * The one problem the strip states, most severe first: sign-in needed with scans queued, storage
 * failure, offline off or grant expired, list not ready, clock, list incomplete, list out of date, not
 * persistent, worker or page not ready.
 * Null when nothing is wrong. `uidUnconfirmed` (the server has not confirmed this account) shows
 * the list-not-ready line (B15).
 */
export function doorProblemLine(
  state: DoorState,
  readiness: DoorReadiness,
  uidUnconfirmed: boolean,
): string | null {
  if (state.signInNeeded && state.queued > 0) {
    return SIGN_IN_NEEDED_COPY.replace('{n}', String(state.queued)).replace(
      '{scans}',
      scansNoun(state.queued),
    );
  }
  if (state.storageFailure !== null) return DOOR_COPY.storageFailure;
  if (state.offlineOff || state.signInNeeded) return DOOR_COPY.offlineOff;
  if (!state.listReady || uidUnconfirmed) return DOOR_COPY.listNotReady;
  // A wrong clock makes readiness report the list as not current (readiness.ts), so it is named
  // before "out of date": the clock is the root cause.
  if (state.clockWarning) return DOOR_COPY.clockWrong;
  // A matching list that is still downloading is not ready; it is not "out of date" either.
  if (!readiness.listComplete) return DOOR_COPY.listNotReady;
  // Online there is signal, so "get signal soon" would contradict the mode line: the list is simply
  // not ready yet.
  if (!readiness.listCurrent) {
    return state.mode === 'online' ? DOOR_COPY.listNotReady : DOOR_COPY.listStale;
  }
  if (state.notPersistent) return DOOR_COPY.notPersistent;
  if (!(readiness.workerActive && readiness.shellComplete)) return DOOR_COPY.listNotReady;
  return null;
}
