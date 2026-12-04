import type { DoorState } from '@/lib/door-offline/controller';
import type { DoorReadiness } from '@/lib/door-offline/readiness';

const SAST_TIME = new Intl.DateTimeFormat('en-ZA', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Africa/Johannesburg',
});

// docs/rules/no-invention.md: the strip carries data only, no sentence. The existing dashed
// border (the W6 test-mark precedent) is the offline mark. Gaps for the designer (spec B9):
// G1 indicator wording and visual, G2 queued-count label, G3 last-sync label, G4 "ready for
// offline" state, G5 stale-list warning, G9 sign-in to send queued scans, G7 clock warning and
// the storage and persistence problems (B10). Those states are exposed as data attributes only.
// F8 adds the readiness answer (worker, stored page, list, storage, queue) the same way: G4 is
// still open, so a door lead reads it from these attributes and no sentence or mark was added.
export function DoorStatusStrip({
  state,
  readiness,
}: {
  state: DoorState;
  readiness: DoorReadiness;
}) {
  const offline = state.mode === 'offline';
  const synced = state.lastSyncAt === null ? null : SAST_TIME.format(new Date(state.lastSyncAt));
  return (
    <div
      data-door-mode={state.mode}
      data-door-list-ready={state.listReady}
      data-door-sign-in-needed={state.signInNeeded}
      data-door-clock-warning={state.clockWarning}
      data-door-storage-failure={state.storageFailure ?? 'none'}
      data-door-not-persistent={state.notPersistent}
      data-door-ready={readiness.ready}
      data-door-ready-worker={readiness.workerActive}
      data-door-ready-shell={readiness.shellComplete}
      data-door-ready-list-complete={readiness.listComplete}
      data-door-ready-list-current={readiness.listCurrent}
      data-door-ready-persisted={readiness.persisted}
      data-door-ready-queue-empty={readiness.queueEmpty}
      className={`mt-3 flex items-center justify-between gap-3 rounded-[2px] border border-rule px-3 py-2 font-mono text-[13px] text-ink${
        offline ? ' border-dashed' : ''
      }`}
    >
      {/* G2 */}
      <span>{state.queued}</span>
      {/* G3 */}
      <span>{synced ?? '—'}</span>
    </div>
  );
}
