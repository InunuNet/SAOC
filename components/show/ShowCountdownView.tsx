// =============================================================
// SAOC — components/show/ShowCountdownView.tsx
// The countdown's markup, with no hooks and no 'use client', so one source draws both the ticking
// Client Component (ShowCountdown) and the Server Component fallback that holds its place while
// the client chunk loads (ShowCountdownFallback). The two must stay the same box: the hero grew
// 143px on the hub at 390 when the countdown arrived after the first paint (mission studio-heroes, C2).
// =============================================================

import { ConfirmationBadge } from './ConfirmationBadge';
import { showLabelWithEdition } from '@/lib/show-identity';

export interface Remain {
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

/** What the server draws, and the client's first paint: the frozen placeholder (no meaningful "now" on the server). */
export const FROZEN_REMAIN: Remain = { days: 0, hours: 0, minutes: 0, seconds: 0 };

// Returns null when the dataset has no usable countdown date. There is deliberately no
// fallback date: a hardcoded ISO date here is an INVENTED date presented as a live
// ticking fact the moment an editor clears countdownDate. When a show-identity fact is
// absent we render the absence — see show-identity-surfaces.golden.md.
export function resolveTargetMs(countdownDate?: string | null): number | null {
  if (!countdownDate) return null;
  const candidate = new Date(countdownDate);
  return Number.isNaN(candidate.getTime()) ? null : candidate.getTime();
}

export interface ShowCountdownViewProps {
  label?: string;
  /** The resolved target (see resolveTargetMs); null draws the "no date" state. */
  hasTarget: boolean;
  remain: Remain;
  edition?: number | null;
  pendingLabel?: string | null;
}

export function ShowCountdownView({
  label,
  hasTarget,
  remain,
  edition,
  pendingLabel,
}: ShowCountdownViewProps) {
  const ariaLabel = `Countdown to the ${showLabelWithEdition(edition, 'National Orchid Show')}`;

  const caption = label ? (
    <p
      data-nos-hero-text="countdown-opens-in"
      className="mb-3 font-sans text-[12px] font-bold uppercase tracking-[0.14em] text-ivory/90"
    >
      {label}
    </p>
  ) : null;

  if (!hasTarget) {
    return (
      <div>
        {caption}
        {/* Same photography-legibility reasoning as the ticking state below. */}
        <p
          data-nos-hero-text="countdown-tbc"
          className="nos-light font-serif font-normal text-[24px] leading-none text-ivory"
        >
          Show dates to be confirmed
        </p>
        <ConfirmationBadge status="pending" pendingLabel={pendingLabel} tone="dark" />
      </div>
    );
  }

  const units = [
    { label: 'Days', value: remain.days },
    { label: 'Hours', value: remain.hours },
    { label: 'Min', value: remain.minutes },
    { label: 'Sec', value: remain.seconds },
  ];

  return (
    <div>
      {caption}
      <div className="flex gap-4 lg:gap-6" role="group" aria-label={ariaLabel}>
        {units.map(({ label: unit, value }) => (
          <div key={unit} className="text-center">
            {/* This countdown's one call site (the national-show landing hero,
              app/(nos)/national-show/page.tsx) sits directly over full-
              bleed photography, not a flat ground. Brand-tint violet
              (text-accent-soft) and a 0.6-alpha label measured well under
              4.5:1 against orchid-yellow.jpg/orchid-pink.jpg's bright petals
              — over a photograph, legibility wins over brand tint (guardrail
              6), so both use solid pale gold instead. */}
            {/* `data-nos-hero-text`: sampled by scripts/checks/nos-hero-contrast.mjs
              at that same one call site. */}
            <div
              data-nos-hero-text={`countdown-${unit.toLowerCase()}-value`}
              className="nos-figure font-serif tracking-[-0.015em] font-light text-[42px] leading-none text-ivory"
            >
              {String(value).padStart(2, '0')}
            </div>
            <div
              data-nos-hero-text={`countdown-${unit.toLowerCase()}-unit`}
              className="mt-1 font-sans text-[12px] font-bold uppercase tracking-[0.14em] text-ivory/90"
            >
              {unit}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
