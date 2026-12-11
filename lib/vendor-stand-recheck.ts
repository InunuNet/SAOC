/**
 * Scheduling rules for the stand payment status page's self-recheck while the order is still
 * pending. Pure so it can be tested without React: the client refresher only wires timers.
 */
export const STAND_RECHECK_INTERVAL_MS = 5_000;
export const STAND_RECHECK_MAX_TRIES = 12;

export interface StandRecheckInput {
  /** Rechecks already triggered. */
  triesDone: number;
  /** False while the browser tab is hidden. */
  tabVisible: boolean;
}

export type StandRecheckDecision = 'refresh' | 'wait' | 'stop';

/** Stop at the cap, pause while hidden, otherwise refresh. */
export function decideStandRecheck({
  triesDone,
  tabVisible,
}: StandRecheckInput): StandRecheckDecision {
  if (triesDone >= STAND_RECHECK_MAX_TRIES) return 'stop';
  if (!tabVisible) return 'wait';
  return 'refresh';
}
