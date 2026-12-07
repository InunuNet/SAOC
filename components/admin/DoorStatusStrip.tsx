import type { DoorState } from '@/lib/door-offline/controller';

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
export function DoorStatusStrip({ state }: { state: DoorState }) {
  const offline = state.mode === 'offline';
  const needsAttention =
    state.signInNeeded ||
    state.storageFailure !== null ||
    state.clockWarning ||
    state.offlineOff ||
    !state.listReady ||
    state.notPersistent;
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
