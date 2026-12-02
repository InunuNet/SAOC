'use client';

import { useState, useSyncExternalStore } from 'react';

import {
  FROZEN_REMAIN,
  ShowCountdownView,
  resolveTargetMs,
  type Remain,
} from './ShowCountdownView';

const TICK_MS = 1_000;

export interface ShowCountdownProps {
  // The caption above the value; it renders with the value, never alone.
  label?: string;
  countdownDate?: string | null;
  /** Edition number from the nationalShow singleton — never hardcoded here. */
  edition?: number | null;
  /** Pending label from showVisitorInfo, for the "no date" state. */
  pendingLabel?: string | null;
}

function compute(targetMs: number): Remain {
  const diff = Math.max(0, targetMs - Date.now());
  return {
    days: Math.floor(diff / 86_400_000),
    hours: Math.floor((diff % 86_400_000) / 3_600_000),
    minutes: Math.floor((diff % 3_600_000) / 60_000),
    seconds: Math.floor((diff % 60_000) / 1_000),
  };
}

// The server has no meaningful "now" to render a countdown against, so it
// always renders the frozen placeholder (FROZEN_REMAIN). useSyncExternalStore guarantees the
// client's first paint matches it exactly (no hydration mismatch), then
// re-renders once mounted with the real, ticking value.
function getServerSnapshot(): Remain {
  return FROZEN_REMAIN;
}

// A tiny external store, one per component instance: it owns the interval
// and a cached snapshot so getSnapshot() returns a stable reference between
// ticks (required by useSyncExternalStore to avoid needless re-renders).
function createCountdownStore(targetMs: number) {
  let snapshot = compute(targetMs);
  const listeners = new Set<() => void>();
  let intervalId: ReturnType<typeof setInterval> | null = null;

  function subscribe(onStoreChange: () => void) {
    listeners.add(onStoreChange);
    if (intervalId === null) {
      intervalId = setInterval(() => {
        snapshot = compute(targetMs);
        listeners.forEach((listener) => listener());
      }, TICK_MS);
    }
    return () => {
      listeners.delete(onStoreChange);
      if (listeners.size === 0 && intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };
  }

  function getSnapshot() {
    return snapshot;
  }

  return { subscribe, getSnapshot };
}

export function ShowCountdown({ label, countdownDate, edition, pendingLabel }: ShowCountdownProps) {
  const targetMs = resolveTargetMs(countdownDate);

  // Lazy initializer: the store (and its interval) is created once per
  // mounted instance, not on every render. Hooks stay unconditional — the
  // "no date" branch is taken after they have run.
  const [{ subscribe, getSnapshot }] = useState(() => createCountdownStore(targetMs ?? Date.now()));

  const remain = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  return (
    <ShowCountdownView
      label={label}
      hasTarget={targetMs !== null}
      remain={remain}
      edition={edition}
      pendingLabel={pendingLabel}
    />
  );
}
