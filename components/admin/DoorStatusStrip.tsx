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
// G-door-2 (interim, designer B4): when any problem state holds, the strip takes the shipped
// already-used treatment and a wordless glyph. Which problem it is still needs the owner's wording.
// F8 adds the readiness answer (worker, stored page, list, storage, queue) the same way: G4 is
// still open, so a door lead reads it from these attributes. Designer A4: a missing worker, stored
// page or complete list takes the existing attention treatment (brass strip and glyph). A queue of
// waiting scans is normal offline and is not a warning, so queueEmpty is left out; persistence is
// covered by the triggers above. A list of another day, or offline decisions switched off, is
// not "current" and takes the same treatment, so a stale list never reads as fine.
export function DoorStatusStrip({
  state,
  readiness,
}: {
  state: DoorState;
  readiness: DoorReadiness;
}) {
  const offline = state.mode === 'offline';
  const needsAttention =
    state.signInNeeded ||
    state.storageFailure !== null ||
    state.clockWarning ||
    state.offlineOff ||
    !state.listReady ||
    state.notPersistent ||
    !(
      readiness.workerActive &&
      readiness.shellComplete &&
      readiness.listComplete &&
      readiness.listCurrent
    );
  const synced = state.lastSyncAt === null ? null : SAST_TIME.format(new Date(state.lastSyncAt));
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
      className={`mt-3 flex items-center justify-between gap-3 rounded-[2px] px-3 py-2 font-mono text-[13px] ${
        offline ? 'border-2 border-dashed border-primary' : 'border border-rule'
      } ${needsAttention ? 'bg-accent text-primary-800' : 'text-ink'}`}
    >
      <span className="flex items-center gap-2">
        {needsAttention ? (
          <span aria-hidden="true" className="text-[18px] leading-none">
            ⚠
          </span>
        ) : null}
        {/* G2 */}
        <span>{state.queued}</span>
      </span>
      {/* G3 */}
      <span>{synced ?? '—'}</span>
    </div>
  );
}
