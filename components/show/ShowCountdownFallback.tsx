// =============================================================
// SAOC — components/show/ShowCountdownFallback.tsx
// Server Component: the Suspense fallback of ShowCountdown. It draws the same frozen first paint the
// client renders (zeros), so the box is already in the first HTML and the hero does not grow when the
// client chunk arrives. Props mirror ShowCountdown.
// =============================================================

import type { ShowCountdownProps } from './ShowCountdown';
import { FROZEN_REMAIN, ShowCountdownView, resolveTargetMs } from './ShowCountdownView';

export function ShowCountdownFallback({
  label,
  countdownDate,
  edition,
  pendingLabel,
}: ShowCountdownProps) {
  return (
    <ShowCountdownView
      label={label}
      hasTarget={resolveTargetMs(countdownDate) !== null}
      remain={FROZEN_REMAIN}
      edition={edition}
      pendingLabel={pendingLabel}
    />
  );
}
