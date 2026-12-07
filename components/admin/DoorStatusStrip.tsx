import { doorProblemLine, lastSyncLine, modeLine, queueLine } from '@/components/admin/doorStrings';
import type { DoorState } from '@/lib/door-offline/controller';
import type { DoorReadiness } from '@/lib/door-offline/readiness';

const SAST_TIME = new Intl.DateTimeFormat('en-ZA', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Africa/Johannesburg',
});

// The strip states its mode, queue and last sync as text, and the one most severe problem
// (components/admin/doorStrings.ts, wording B1-B14). Only the problem line is a polite live
// region so a change in it is announced (the queue count changes too often to read out); the border and brass treatment stay a second cue, never the only one. Designer A4:
// a missing worker, stored page or complete list takes the attention treatment; a queue of
// waiting scans is normal offline and is not a warning, so queueEmpty is left out. A list of
// another day, or offline decisions switched off, is not "current" and takes the same treatment.
export function DoorStatusStrip({
  state,
  readiness,
  uidUnconfirmed = false,
}: {
  state: DoorState;
  readiness: DoorReadiness;
  /** The page is hydrating its uid and the server has not confirmed one (B15). */
  uidUnconfirmed?: boolean;
}) {
  const offline = state.mode === 'offline';
  const needsAttention =
    state.signInNeeded ||
    state.storageFailure !== null ||
    state.clockWarning ||
    state.offlineOff ||
    !state.listReady ||
    uidUnconfirmed ||
    state.notPersistent ||
    !(
      readiness.workerActive &&
      readiness.shellComplete &&
      readiness.listComplete &&
      readiness.listCurrent
    );
  const synced = state.lastSyncAt === null ? null : SAST_TIME.format(new Date(state.lastSyncAt));
  const problem = doorProblemLine(state, readiness, uidUnconfirmed);
  return (
    <div
      data-door-mode={state.mode}
      data-door-list-ready={state.listReady}
      data-door-sign-in-needed={state.signInNeeded}
      data-door-clock-warning={state.clockWarning}
      data-door-offline-off={state.offlineOff}
      data-door-storage-failure={state.storageFailure ?? 'none'}
      data-door-not-persistent={state.notPersistent}
      data-door-ready={readiness.ready}
      data-door-ready-worker={readiness.workerActive}
      data-door-ready-shell={readiness.shellComplete}
      data-door-ready-list-complete={readiness.listComplete}
      data-door-ready-list-current={readiness.listCurrent}
      data-door-ready-persisted={readiness.persisted}
      data-door-ready-queue-empty={readiness.queueEmpty}
      className={`mt-3 flex items-start justify-between gap-3 rounded-[2px] px-3 py-2 font-mono text-[13px] ${
        offline ? 'border-2 border-dashed border-primary' : 'border border-rule'
      } ${needsAttention ? 'bg-accent text-primary-800' : 'text-ink'}`}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <span className="flex items-center gap-2">
          {needsAttention ? (
            <span aria-hidden="true" className="text-[18px] leading-none">
              ⚠
            </span>
          ) : null}
          <span>{modeLine(state.mode)}</span>
        </span>
        <span>{queueLine(state.queued)}</span>
        <span role="status" aria-live="polite" className="break-words font-bold">
          {problem}
        </span>
      </div>
      {synced === null ? null : <span className="shrink-0">{lastSyncLine(synced)}</span>}
    </div>
  );
}
